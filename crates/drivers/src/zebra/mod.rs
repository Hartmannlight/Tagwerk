//! Driver `zebra-zpl` (spec 8.5): USB (Linux), chardev and TCP 9100. Raster jobs as `^GFA` with Z64 (or hex) per page
//! group with `^PQ n`; status via `~HS`, identification via `~HI` and `^HH`. Device settings are never embedded in jobs.
pub mod transport;
pub mod zpl;

use std::collections::BTreeMap;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tagwerk_protocol::{
    Accepts, ActionDescriptor, ApplyState, Capabilities, CapabilityOverrides, Condition, ConditionCode, Confirmation, Connection, JsonMap, MediaAlignment, Persisted, PrinterState, PrinterStatus, Severity,
};
use tracing::{debug, warn};

use crate::{ActionOutcome, ApplyOutcome, Device, Discovered, DiscoveryConfig, Driver, DriverError, Identity, MonoBitmap, PrintError, PrintKind, PrintOutcome, PrintPayload, ProgressSink, SettingsSnapshot};
use transport::Session;
use zpl::{GraphicEncoding, HostStatus};

pub const NAME: &str = "zebra-zpl";

pub struct ZebraDriver;

#[async_trait]
impl Driver for ZebraDriver {
    fn name(&self) -> &'static str {
        NAME
    }

    async fn discover(&self, cfg: &DiscoveryConfig) -> Vec<Discovered> {
        #[cfg(target_os = "linux")]
        if cfg.usb {
            return tokio::task::spawn_blocking(|| transport::usb::list(transport::usb::ZEBRA_VENDOR))
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|c| {
                    let connection = Connection::Usb { vendor_id: c.vendor_id as u32, product_id: c.product_id as u32, serial: c.serial.clone() };
                    Discovered { local_id: connection.address(), driver: NAME.into(), model: c.product.unwrap_or_else(|| "Zebra".into()), serial: c.serial, connection }
                })
                .collect();
        }
        let _ = cfg;
        vec![]
    }

    async fn open(&self, conn: &Connection) -> Result<Box<dyn Device>, DriverError> {
        match conn {
            Connection::Tcp { .. } | Connection::Chardev { .. } => {}
            #[cfg(target_os = "linux")]
            Connection::Usb { .. } => {}
            other => return Err(DriverError::Unsupported(format!("zebra-zpl cannot use connection {}", other.address()))),
        }
        // no I/O here: a manually added network printer may be switched off
        Ok(Box::new(ZebraDevice::new(conn.clone())))
    }
}

/// Model-table defaults (spec 8.5 "Druckbreite").
fn default_width(model: &str, dpi: u32) -> u32 {
    let m = model.to_ascii_uppercase();
    let narrow = ["ZD410", "ZD411", "LP2824", "TLP2824"];
    if narrow.iter().any(|x| m.starts_with(x)) {
        return if dpi >= 300 { 600 } else { 448 };
    }
    match dpi {
        d if d >= 600 => 2496,
        d if d >= 300 => 1248,
        _ => 832,
    }
}

/// Head width in dots (D-128). `^HH` "PRINT WIDTH" is only the configured `^PW` (a GK420t with 50 mm labels reports
/// 384 although its head is 832 dots wide); the head width is the leading number of "RESOLUTION" (`832 8/MM FULL`).
/// Without that line: the larger of PRINT WIDTH and the model table.
fn head_width(hh: &BTreeMap<String, String>, model: &str, dpi: u32) -> u32 {
    let num = |k: &str| hh.get(k).and_then(|x| zpl::leading_number(x)).map(|n| n as u32).filter(|&n| n > 0);
    num("RESOLUTION").unwrap_or_else(|| num("PRINT WIDTH").unwrap_or(0).max(default_width(model, dpi)))
}

pub struct ZebraDevice {
    conn: Connection,
    caps: Capabilities,
    overrides: Option<CapabilityOverrides>,
    identity: Option<Identity>,
    hh: BTreeMap<String, String>,
    identified: bool,
}

impl ZebraDevice {
    pub fn new(conn: Connection) -> Self {
        ZebraDevice {
            conn,
            caps: Capabilities {
                dpi: 203,
                print_width_dots: 832,
                max_length_dots: None,
                accepts: vec![Accepts::Raster, Accepts::Zpl],
                media_alignment: MediaAlignment::Left,
                thermal_transfer: false,
                cutter: false,
                peeler: false,
                device_confirmation: false,
                status_query: true,
                odometer: false,
                battery: false,
            },
            identity: None,
            hh: BTreeMap::new(),
            identified: false,
            overrides: None,
        }
    }

    /// Opens a session; connection setup is retried up to 3× (100 ms / 500 ms) – no job byte was written yet (spec 8.1).
    async fn session(&self) -> std::io::Result<Session> {
        let mut last = None;
        for (i, backoff) in [0u64, 100, 500].into_iter().enumerate() {
            if backoff > 0 {
                tokio::time::sleep(Duration::from_millis(backoff)).await;
            }
            match self.open_once().await {
                Ok(s) => return Ok(s),
                Err(e) => {
                    debug!(attempt = i + 1, error = %e, "zebra connect failed");
                    last = Some(e);
                }
            }
        }
        Err(last.unwrap())
    }

    async fn open_once(&self) -> std::io::Result<Session> {
        match &self.conn {
            Connection::Tcp { host, port } => Ok(Session::Tcp(transport::connect_tcp(host, *port).await?)),
            Connection::Chardev { path } => Ok(Session::Chardev(transport::open_chardev(path).await?)),
            #[cfg(target_os = "linux")]
            Connection::Usb { vendor_id, product_id, serial } => Ok(Session::Usb(transport::usb::UsbSession::open(*vendor_id as u16, *product_id as u16, serial.as_deref()).await?)),
            _ => Err(std::io::Error::other("unsupported connection")),
        }
    }

    /// One query on its own session; `complete` may end reading early.
    async fn query(&self, cmd: &str, complete: &(dyn Fn(&[u8]) -> bool + Sync)) -> Result<Vec<u8>, DriverError> {
        let mut s = self.session().await.map_err(|e| DriverError::Offline(e.to_string()))?;
        s.write(cmd.as_bytes()).await.map_err(|e| DriverError::Io(e.to_string()))?;
        let r = s.read_response(complete).await.map_err(|e| DriverError::Io(e.to_string()));
        s.close().await;
        r
    }

    async fn send(&self, zpl: &str) -> Result<(), DriverError> {
        let mut s = self.session().await.map_err(|e| DriverError::Offline(e.to_string()))?;
        let r = s.write(zpl.as_bytes()).await.map_err(|e| DriverError::Io(e.to_string()));
        s.close().await;
        r
    }

    async fn host_status(&self) -> Result<HostStatus, DriverError> {
        let r = self.query("~HS", &|b| b.iter().filter(|&&c| c == 3).count() >= 3).await?;
        if r.is_empty() {
            return Err(DriverError::Offline("no answer to ~HS".into()));
        }
        zpl::parse_hs(&r).ok_or_else(|| DriverError::Io(format!("cannot parse ~HS answer ({} bytes)", r.len())))
    }

    async fn read_hh(&mut self) -> Result<BTreeMap<String, String>, DriverError> {
        let r = self.query("^XA^HH^XZ", &|b| b.ends_with(b"\x03") || b.ends_with(b"\x03\r\n")).await?;
        let m = zpl::parse_hh(&r);
        if m.is_empty() {
            return Err(DriverError::Io("no ^HH answer".into()));
        }
        self.hh = m.clone();
        Ok(m)
    }

    fn settings_from_hh(&self, hh: &BTreeMap<String, String>) -> JsonMap {
        let mut v = JsonMap::new();
        let num = |k: &str| hh.get(k).and_then(|x| zpl::leading_number(x));
        if let Some(n) = num("DARKNESS") {
            v.insert("darkness".into(), json!(n.round() as i64));
        }
        if let Some(n) = num("PRINT SPEED") {
            v.insert("printSpeed".into(), json!(n.round() as i64));
        }
        if let Some(m) = hh.get("PRINT METHOD") {
            let m = m.to_ascii_uppercase();
            if m.starts_with("THERMAL") {
                v.insert("printMethod".into(), json!("thermal_transfer"));
            } else if m.starts_with("DIRECT") {
                v.insert("printMethod".into(), json!("direct_thermal"));
            }
        }
        if let Some(m) = hh.get("MEDIA TYPE") {
            let m = m.to_ascii_uppercase();
            let s = hh.get("SENSOR TYPE").map(|x| x.to_ascii_uppercase()).unwrap_or_default();
            let t = if m.contains("CONTIN") {
                Some("continuous")
            } else if m.contains("MARK") || s.contains("MARK") {
                Some("mark")
            } else if m.contains("GAP") || m.contains("NON-CONT") || m.contains("WEB") {
                Some("gap")
            } else {
                None
            };
            if let Some(t) = t {
                v.insert("mediaTracking".into(), json!(t));
            }
        }
        if let Some(m) = hh.get("PRINT MODE") {
            let m = m.to_ascii_uppercase();
            let t = [("TEAR", "tear_off"), ("PEEL", "peel_off"), ("CUT", "cutter"), ("REWIND", "rewind"), ("APPLIC", "applicator"), ("KIOSK", "kiosk")].iter().find(|(k, _)| m.contains(k)).map(|(_, v)| *v);
            if let Some(t) = t {
                v.insert("printMode".into(), json!(t));
            }
        }
        for (label, key) in [("PRINT WIDTH", "printWidth"), ("LABEL LENGTH", "labelLength"), ("LABEL TOP", "labelTop"), ("LEFT POSITION", "leftPosition")] {
            if let Some(n) = num(label) {
                v.insert(key.into(), json!(n.round() as i64));
            }
        }
        v
    }

    async fn identify_inner(&mut self) -> Result<Identity, DriverError> {
        let hi = self.query("~HI", &|b| b.contains(&3u8)).await?;
        let hi = zpl::parse_hi(&hi).ok_or_else(|| DriverError::Io("no ~HI answer".into()))?;
        if let Some(d) = hi.dpi {
            self.caps.dpi = d;
        }
        let hh = self.read_hh().await.unwrap_or_default();
        self.caps.print_width_dots = head_width(&hh, &hi.model, self.caps.dpi);
        // thermal transfer is only claimed when the printer currently reports it (spec 8.2: unsure → false)
        self.caps.thermal_transfer = hh.get("PRINT METHOD").is_some_and(|m| m.to_ascii_uppercase().starts_with("THERMAL"));
        let serial = match &self.conn {
            Connection::Usb { serial, .. } => serial.clone(),
            Connection::Tcp { .. } => {
                let r = self.query("! U1 getvar \"device.unique_id\"\r\n", &|b| b.ends_with(b"\"")).await.unwrap_or_default();
                let s = String::from_utf8_lossy(&r).trim().trim_matches('"').trim().to_string();
                (!s.is_empty() && s != "?").then_some(s)
            }
            _ => None,
        };
        let id = Identity { model: hi.model, serial, firmware: Some(hi.firmware) };
        self.identity = Some(id.clone());
        self.identified = true;
        Ok(id)
    }

    fn effective_caps(&self) -> Capabilities {
        match &self.overrides {
            Some(o) => self.caps.with_overrides(o),
            None => self.caps.clone(),
        }
    }

    fn graphic_encoding(job_settings: &JsonMap) -> GraphicEncoding {
        GraphicEncoding::from_setting(job_settings.get("graphicEncoding"))
    }

    /// Raster test pattern (spec 8.5 action `test_pattern`): 1 mm frame, diagonals; caption as ZPL text.
    /// Size: the printer's configured print width and label length from `^HH` (the media it is set up for), else 2" × 1".
    fn test_pattern(&self) -> String {
        let dpi = self.caps.dpi;
        let hh = |k: &str| self.hh.get(k).and_then(|x| zpl::leading_number(x)).map(|n| n as u32).filter(|&n| n >= dpi / 4);
        let w = hh("PRINT WIDTH").unwrap_or(dpi * 2).min(self.effective_caps().print_width_dots);
        let h = hh("LABEL LENGTH").unwrap_or(dpi).min(dpi * 4);
        let mm = (dpi as f64 / 25.4).round() as u32;
        let mut bmp = MonoBitmap::new(w, h, dpi);
        for y in 0..h {
            for x in 0..w {
                let frame = x < mm || y < mm || x >= w - mm || y >= h - mm;
                let d1 = (x as i64 * h as i64 - y as i64 * w as i64).abs() < (w.max(h) as i64) * 2;
                let d2 = (x as i64 * h as i64 - (h - 1 - y) as i64 * w as i64).abs() < (w.max(h) as i64) * 2;
                if frame || d1 || d2 {
                    bmp.set(x, y, true);
                }
            }
        }
        let g = zpl::label_format(&bmp, 1, 0, GraphicEncoding::Z64);
        let caption = format!("^FO{x},{y}^A0N,{s},{s}^FR^FDTagwerk {dpi}^FS\n^PQ1", x = mm * 4, y = h / 2 - mm * 2, s = mm * 4);
        g.replace("^PQ1,0,1,Y", &caption)
    }
}

fn condition(code: ConditionCode, severity: Severity, msg: &str) -> Condition {
    Condition { code, severity, message: Some(msg.into()) }
}

pub fn status_from_hs(s: &HostStatus) -> PrinterStatus {
    let mut c = vec![];
    if s.paper_out {
        c.push(condition(ConditionCode::PaperOut, Severity::Error, "Papier/Etiketten leer"));
    }
    if s.ribbon_out && s.thermal_transfer_mode {
        c.push(condition(ConditionCode::RibbonOut, Severity::Error, "Farbband leer"));
    }
    if s.head_open {
        c.push(condition(ConditionCode::HeadOpen, Severity::Error, "Druckkopf offen"));
    }
    if s.paused {
        // a paused Zebra buffers jobs and prints them later – the job should wait in the hub instead (spec 8.3)
        c.push(condition(ConditionCode::Paused, Severity::Error, "Drucker pausiert"));
    }
    if s.head_too_hot {
        c.push(condition(ConditionCode::HeadTooHot, Severity::Error, "Druckkopf zu heiß"));
    }
    if s.head_too_cold {
        c.push(condition(ConditionCode::HeadTooCold, Severity::Warning, "Druckkopf zu kalt"));
    }
    if s.buffer_full {
        c.push(condition(ConditionCode::BufferFull, Severity::Warning, "Empfangspuffer voll"));
    }
    let state = if s.paused && c.len() == 1 {
        PrinterState::Paused
    } else if c.iter().any(|x| x.severity == Severity::Error) {
        PrinterState::Attention
    } else if s.formats_in_buffer > 0 || s.labels_remaining > 0 {
        PrinterState::Printing
    } else {
        PrinterState::Ready
    };
    PrinterStatus { state, conditions: c, battery_percent: None, odometer: None, firmware: None }
}

fn str_enum(values: &[&str], labels: &[&str], title: &str, group: &str) -> Value {
    json!({ "type": "string", "enum": values, "x-enumLabels": labels, "title": title, "x-scope": "device", "x-persistable": true, "x-group": group })
}

#[async_trait]
impl Device for ZebraDevice {
    async fn identify(&mut self) -> Result<Identity, DriverError> {
        self.identify_inner().await
    }

    fn capabilities(&self) -> Capabilities {
        self.caps.clone()
    }

    fn settings_schema(&self) -> JsonMap {
        let mut props = serde_json::Map::new();
        let dev = |mut v: Value| {
            let o = v.as_object_mut().unwrap();
            o.insert("x-scope".into(), json!("device"));
            o.insert("x-persistable".into(), json!(true));
            v
        };
        props.insert("darkness".into(), dev(json!({ "type": "integer", "minimum": 0, "maximum": 30, "title": "Schwärzung", "x-group": "Druckqualität" })));
        props.insert("printSpeed".into(), dev(json!({ "type": "integer", "minimum": 2, "maximum": 14, "title": "Druckgeschwindigkeit", "x-unit": "ips", "x-group": "Druckqualität" })));
        if self.caps.thermal_transfer {
            props.insert("printMethod".into(), str_enum(&["direct_thermal", "thermal_transfer"], &["Thermodirekt", "Thermotransfer"], "Druckverfahren", "Medium"));
        }
        props.insert("mediaTracking".into(), str_enum(&["gap", "mark", "continuous"], &["Lücke", "Schwarzmarke", "Endlos"], "Medienerkennung", "Medium"));
        let mut modes = vec!["tear_off"];
        let mut labels = vec!["Abreißen"];
        if self.caps.peeler {
            modes.push("peel_off");
            labels.push("Spenden");
        }
        if self.caps.cutter {
            modes.push("cutter");
            labels.push("Schneiden");
        }
        props.insert("printMode".into(), str_enum(&modes, &labels, "Ausgabemodus", "Ausgabe"));
        props.insert("printWidth".into(), dev(json!({ "type": "integer", "minimum": 2, "maximum": self.caps.print_width_dots.max(2), "title": "Druckbreite", "x-unit": "dots", "x-group": "Medium", "x-advanced": true })));
        props.insert("labelLength".into(), dev(json!({ "type": "integer", "minimum": 1, "maximum": 32000, "title": "Etikettenlänge (endlos)", "x-unit": "dots", "x-group": "Medium", "x-advanced": true })));
        props.insert("labelTop".into(), dev(json!({ "type": "integer", "minimum": -120, "maximum": 120, "title": "Etikettenanfang", "x-unit": "dots", "x-group": "Position" })));
        props.insert("leftPosition".into(), dev(json!({ "type": "integer", "minimum": -9999, "maximum": 9999, "title": "Linke Position", "x-unit": "dots", "x-group": "Position" })));
        props.insert(
            "graphicEncoding".into(),
            json!({ "type": "string", "enum": ["z64", "hex"], "x-enumLabels": ["Z64 (komprimiert)", "Hex"], "default": "z64", "title": "Grafik-Kodierung", "x-scope": "job", "x-group": "Ausgabe", "x-advanced": true }),
        );
        json!({ "type": "object", "properties": props }).as_object().unwrap().clone()
    }

    fn actions(&self) -> Vec<ActionDescriptor> {
        let a = |id: &str, label: &str, dangerous: bool, d: &str| ActionDescriptor { id: id.into(), label: label.into(), dangerous: dangerous.then_some(true), description: Some(d.into()) };
        let mut v = vec![
            a("test_pattern", "Testmuster", false, "Rahmen, Diagonalen und Auflösung"),
            a("feed", "Vorschub", false, "Ein Etikett vorschieben"),
            a("calibrate", "Medien kalibrieren", false, "Verbraucht einige Etiketten"),
            a("config_label", "Konfigurationsetikett", false, "Druckt die Gerätekonfiguration"),
        ];
        if matches!(self.conn, Connection::Tcp { .. }) {
            v.push(a("network_label", "Netzwerketikett", false, "Druckt die Netzwerkkonfiguration"));
        }
        v.push(a("pause", "Pause", false, "Drucker anhalten"));
        v.push(a("resume", "Fortsetzen", false, "Drucker fortsetzen"));
        v.push(a("cancel_all", "Puffer löschen", true, "Löscht alle Formate im Gerätepuffer"));
        v
    }

    async fn status(&mut self) -> Result<PrinterStatus, DriverError> {
        let hs = self.host_status().await?;
        // identify lazily once the printer answers (a manually added printer may be off at attach time)
        if !self.identified {
            if let Err(e) = self.identify_inner().await {
                debug!(error = %e, "zebra identify failed");
            }
        }
        let mut st = status_from_hs(&hs);
        st.firmware = self.identity.as_ref().and_then(|i| i.firmware.clone());
        Ok(st)
    }

    async fn read_settings(&mut self) -> Result<SettingsSnapshot, DriverError> {
        let hh = self.read_hh().await?;
        let raw = hh.iter().map(|(k, v)| format!("{v}  {k}")).collect::<Vec<_>>().join("\n");
        Ok(SettingsSnapshot { values: self.settings_from_hh(&hh), raw: Some(raw) })
    }

    /// Atomic apply (spec 8.5): read → send changed values → read back and compare → optional `^JUS` → read again.
    async fn apply_settings(&mut self, values: &JsonMap, persist: bool) -> Result<ApplyOutcome, DriverError> {
        let before = self.read_hh().await.map(|h| self.settings_from_hh(&h))?;
        let mut sd = None;
        let mut cmds = String::new();
        let mut requested = JsonMap::new();
        for (k, v) in values {
            if k == "graphicEncoding" || before.get(k) == Some(v) {
                continue;
            }
            let int = || v.as_i64().ok_or_else(|| DriverError::Invalid(format!("{k} must be an integer")));
            let s = || v.as_str().ok_or_else(|| DriverError::Invalid(format!("{k} must be a string")));
            match k.as_str() {
                "darkness" => sd = Some(format!("~SD{:02}", int()?.clamp(0, 30))),
                "printSpeed" => cmds.push_str(&format!("^PR{}", int()?.clamp(1, 14))),
                "printMethod" => cmds.push_str(match s()? {
                    "thermal_transfer" => "^MTT",
                    "direct_thermal" => "^MTD",
                    x => return Err(DriverError::Invalid(format!("printMethod {x}"))),
                }),
                "mediaTracking" => cmds.push_str(match s()? {
                    "gap" => "^MNY",
                    "mark" => "^MNM",
                    "continuous" => "^MNN",
                    x => return Err(DriverError::Invalid(format!("mediaTracking {x}"))),
                }),
                "printMode" => cmds.push_str(match s()? {
                    "tear_off" => "^MMT",
                    "peel_off" => "^MMP",
                    "cutter" => "^MMC",
                    "rewind" => "^MMR",
                    "applicator" => "^MMA",
                    "kiosk" => "^MMK",
                    x => return Err(DriverError::Invalid(format!("printMode {x}"))),
                }),
                "printWidth" => cmds.push_str(&format!("^PW{}", int()?)),
                "labelLength" => cmds.push_str(&format!("^LL{}", int()?)),
                "labelTop" => cmds.push_str(&format!("^LT{}", int()?)),
                "leftPosition" => cmds.push_str(&format!("^LS{}", int()?)),
                other => return Err(DriverError::Invalid(format!("unknown setting {other}"))),
            }
            requested.insert(k.clone(), v.clone());
        }
        if let Some(sd) = &sd {
            self.send(sd).await?;
        }
        if !cmds.is_empty() {
            self.send(&format!("^XA{cmds}^XZ")).await?;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let mut readback = self.read_hh().await.map(|h| self.settings_from_hh(&h))?;
        let mismatches: Vec<String> = requested.iter().filter(|(k, v)| readback.get(*k) != Some(*v)).map(|(k, _)| k.clone()).collect();
        let state = if mismatches.is_empty() {
            ApplyState::Applied
        } else if mismatches.len() < requested.len() {
            ApplyState::PartiallyApplied
        } else {
            ApplyState::Failed
        };
        let persisted = if !persist {
            Persisted::NotRequested
        } else if !mismatches.is_empty() {
            Persisted::Failed
        } else {
            self.send("^XA^JUS^XZ").await?;
            tokio::time::sleep(Duration::from_millis(500)).await;
            match self.read_hh().await {
                Ok(h) => {
                    readback = self.settings_from_hh(&h);
                    if requested.iter().all(|(k, v)| readback.get(k) == Some(v)) {
                        Persisted::SentVerified
                    } else {
                        Persisted::SentUnverified
                    }
                }
                Err(_) => Persisted::SentUnverified,
            }
        };
        if let Some(t) = values.get("graphicEncoding") {
            readback.insert("graphicEncoding".into(), t.clone());
        }
        Ok(ApplyOutcome { state, readback, persisted, mismatches, error: None })
    }

    async fn print(&mut self, job: &PrintPayload, progress: &dyn ProgressSink) -> Result<PrintOutcome, PrintError> {
        let fail = |labels_done: u32, bytes_sent: u64, safe: bool, code: &str, message: String| PrintError { labels_done, bytes_sent, safe, code: code.into(), message };
        // build everything before the first byte
        let chunks: Vec<(Vec<u8>, u32)> = match &job.kind {
            PrintKind::Raster { pages, sequence, .. } => {
                let enc = Self::graphic_encoding(&job.job_settings);
                let caps = self.effective_caps();
                let centered = caps.media_alignment == MediaAlignment::Center;
                let mut out = vec![];
                for (page, n) in zpl::group_sequence(sequence) {
                    let p = pages.get(page).ok_or_else(|| fail(0, 0, true, "invalid_payload", format!("page {page} missing")))?;
                    let x = zpl::x_offset(caps.print_width_dots, p.width_dots, centered);
                    out.push((zpl::label_format(p, n, x, enc).into_bytes(), n));
                }
                out
            }
            PrintKind::Raw { bytes } => vec![(bytes.clone(), 1)],
        };
        let mut session = self.session().await.map_err(|e| fail(0, 0, true, "printer_offline", e.to_string()))?;
        let mut labels = 0u32;
        let mut bytes = 0u64;
        for (data, n) in chunks {
            if let Err(e) = session.write(&data).await {
                warn!(error = %e, labels, "zebra write failed");
                // partial write of this group: unclear whether a label was printed
                return Err(fail(labels, bytes, false, "io_error", e.to_string()));
            }
            labels += n;
            bytes += data.len() as u64;
            progress.progress(labels, bytes, Confirmation::Transport);
        }
        session.close().await;
        Ok(PrintOutcome { labels_done: labels, bytes_sent: bytes, confirmation: Confirmation::Transport })
    }

    fn set_capability_overrides(&mut self, overrides: Option<&CapabilityOverrides>) {
        self.overrides = overrides.cloned();
    }

    async fn run_action(&mut self, action: &str, _params: &JsonMap) -> Result<ActionOutcome, DriverError> {
        let cmd = match action {
            "feed" => "~PH".to_string(),
            "calibrate" => "~JC".to_string(),
            "config_label" => "~WC".to_string(),
            "network_label" => "~WL".to_string(),
            "pause" => "~PP".to_string(),
            "resume" => "~PS".to_string(),
            "cancel_all" => "~JA".to_string(),
            "test_pattern" => {
                if !self.identified {
                    let _ = self.identify_inner().await;
                }
                self.test_pattern()
            }
            other => return Err(DriverError::Unsupported(format!("action {other}"))),
        };
        self.send(&cmd).await?;
        Ok(ActionOutcome { ok: true, message: None, data: None })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct Sink(Mutex<Vec<u32>>);
    impl ProgressSink for Sink {
        fn progress(&self, labels_done: u32, _bytes: u64, c: Confirmation) {
            assert_eq!(c, Confirmation::Transport);
            self.0.lock().unwrap().push(labels_done);
        }
    }

    /// Minimal ZPL printer on a TCP port: answers ~HI/~HS/^HH, records everything else.
    async fn fake_printer(paper_out: bool) -> (u16, Arc<Mutex<Vec<u8>>>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = got.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else { break };
                let g = g.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    let mut all = Vec::new();
                    loop {
                        let n = match tokio::time::timeout(Duration::from_millis(150), s.read(&mut buf)).await {
                            Ok(Ok(0)) | Err(_) => break,
                            Ok(Ok(n)) => n,
                            Ok(Err(_)) => break,
                        };
                        all.extend_from_slice(&buf[..n]);
                        let t = String::from_utf8_lossy(&all).to_string();
                        if t.contains("~HI") {
                            let _ = s.write_all(b"\x02ZD421-300dpi,V84.20.18Z,12,8192KB\x03\r\n").await;
                            return;
                        }
                        if t.contains("~HS") {
                            let l1 = format!("\x02030,{},0,0400,000,0,0,0,000,0,0,0\x03\r\n", paper_out as u8);
                            let _ = s.write_all(l1.as_bytes()).await;
                            let _ = s.write_all(b"\x02001,0,0,0,0,2,6,0,00000000,1,000\x03\r\n\x021234,0\x03\r\n").await;
                            return;
                        }
                        if t.contains("^HH") {
                            let _ = s.write_all(b"\x02\r\n  +10.0     DARKNESS\r\n  1248      PRINT WIDTH\r\n  DIRECT-THERMAL   PRINT METHOD\r\n\x03\r\n").await;
                            return;
                        }
                        if t.contains("getvar") {
                            let _ = s.write_all(b"\"XXZKJ123456\"").await;
                            return;
                        }
                    }
                    g.lock().unwrap().extend_from_slice(&all);
                });
            }
        });
        (port, got)
    }

    #[tokio::test]
    async fn identifies_and_reports_status_over_tcp() {
        let (port, _) = fake_printer(true).await;
        let mut d = ZebraDevice::new(Connection::Tcp { host: "127.0.0.1".into(), port });
        let id = d.identify().await.unwrap();
        assert_eq!(id.model, "ZD421-300dpi");
        assert_eq!(id.serial.as_deref(), Some("XXZKJ123456"));
        let c = d.capabilities();
        assert_eq!(c.dpi, 300);
        assert_eq!(c.print_width_dots, 1248);
        assert!(!c.thermal_transfer);
        let st = d.status().await.unwrap();
        assert_eq!(st.state, PrinterState::Attention);
        assert_eq!(st.conditions[0].code, ConditionCode::PaperOut);
        assert!(!d.settings_schema().get("properties").unwrap().as_object().unwrap().contains_key("printMethod"));
    }

    #[tokio::test]
    async fn prints_groups_with_pq_and_decodable_z64() {
        let (port, got) = fake_printer(false).await;
        let mut d = ZebraDevice::new(Connection::Tcp { host: "127.0.0.1".into(), port });
        let mut a = MonoBitmap::new(406, 203, 203);
        a.set(5, 5, true);
        let mut b = MonoBitmap::new(406, 203, 203);
        b.set(400, 200, true);
        let payload = PrintPayload { kind: PrintKind::Raster { dpi: 203, pages: vec![a.clone(), b.clone()], sequence: vec![0, 0, 1] }, job_settings: Default::default() };
        let sink = Sink(Mutex::new(vec![]));
        let out = d.print(&payload, &sink).await.unwrap();
        assert_eq!(out.labels_done, 3);
        assert_eq!(*sink.0.lock().unwrap(), vec![2, 3]);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let text = String::from_utf8(got.lock().unwrap().clone()).unwrap();
        let formats: Vec<&str> = text.split("^XZ").filter(|s| s.contains("^XA")).collect();
        assert_eq!(formats.len(), 2);
        assert!(formats[0].contains("^PQ2,0,1,Y"));
        assert!(formats[1].contains("^PQ1,0,1,Y"));
        for (f, bmp) in formats.iter().zip([&a, &b]) {
            let field = f.split("^GFA,").nth(1).unwrap().splitn(4, ',').nth(3).unwrap().split('\n').next().unwrap();
            assert_eq!(zpl::decode_z64(field).unwrap(), bmp.data);
        }
    }

    #[tokio::test]
    async fn connection_refused_is_safe_failure() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        drop(l);
        let mut d = ZebraDevice::new(Connection::Tcp { host: "127.0.0.1".into(), port });
        let payload = PrintPayload { kind: PrintKind::Raster { dpi: 203, pages: vec![MonoBitmap::new(8, 8, 203)], sequence: vec![0] }, job_settings: Default::default() };
        let e = d.print(&payload, &Sink(Mutex::new(vec![]))).await.unwrap_err();
        assert!(e.safe);
        assert_eq!(e.labels_done, 0);
        assert!(matches!(d.status().await, Err(DriverError::Offline(_))));
    }

    #[test]
    fn paused_only_is_paused_state() {
        let st = status_from_hs(&HostStatus { paused: true, ..Default::default() });
        assert_eq!(st.state, PrinterState::Paused);
        let st = status_from_hs(&HostStatus { labels_remaining: 3, ..Default::default() });
        assert_eq!(st.state, PrinterState::Printing);
    }

    /// Excerpt of a real GK420t (V61.17.17Z, 50 mm labels, ^PW384) `^HH` answer.
    const GK420T_HH: &[u8] = b"\x02\r\n  15.0                DARKNESS          \r\n  5 IPS               PRINT SPEED       \r\n  +000                TEAR OFF          \r\n  TEAR OFF            PRINT MODE        \r\n  GAP/NOTCH           MEDIA TYPE        \r\n  WEB                 SENSOR TYPE       \r\n  THERMAL-TRANS.      PRINT METHOD      \r\n  384                 PRINT WIDTH       \r\n  0240                LABEL LENGTH      \r\n  +000                LABEL TOP         \r\n  +0000               LEFT POSITION     \r\n  832 8/MM FULL       RESOLUTION        \r\n  29J145001120        SERIAL NUMBER     \r\n\x03\r\n";

    #[test]
    fn head_width_from_resolution_not_configured_print_width() {
        let hh = zpl::parse_hh(GK420T_HH);
        assert_eq!(head_width(&hh, "GK420t-200dpi", 203), 832);
        let mut no_res = hh.clone();
        no_res.remove("RESOLUTION");
        assert_eq!(head_width(&no_res, "GK420t-200dpi", 203), 832, "model table wins over a narrower ^PW");
        assert_eq!(head_width(&no_res, "ZD410-203dpi", 203), 448);
        let d = ZebraDevice::new(Connection::Tcp { host: "x".into(), port: 9100 });
        let s = d.settings_from_hh(&hh);
        assert_eq!(s["darkness"], json!(15));
        assert_eq!(s["printSpeed"], json!(5));
        assert_eq!(s["printMethod"], json!("thermal_transfer"));
        assert_eq!(s["mediaTracking"], json!("gap"));
        assert_eq!(s["printMode"], json!("tear_off"));
        assert_eq!(s["printWidth"], json!(384));
        assert_eq!(s["labelLength"], json!(240));
    }
}
