//! Driver `niimbot-b1` (spec 8.6): NIIMBOT B1 only (model id 4096), serial (USB CDC-ACM) and BLE.
//! The link stays open while idle and is reopened after errors.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tagwerk_protocol::{
    Accepts, ActionDescriptor, ApplyState, Capabilities, Condition, ConditionCode, Confirmation, Connection, JsonMap, MediaAlignment, Persisted,
    PrinterState, PrinterStatus, Severity,
};
use tracing::{debug, info, warn};

use crate::{
    ActionOutcome, ApplyOutcome, Device, Discovered, DiscoveryConfig, Driver, DriverError, Identity, MonoBitmap, PrintError, PrintKind, PrintOutcome,
    PrintPayload, ProgressSink, SettingsSnapshot,
};

pub mod link;
pub mod proto;

use link::{Conn, ConnError, Link};
use proto::{info as inf, Packet};

pub const NAME: &str = "niimbot-b1";
pub const VENDOR_ID: u16 = 0x3513;
const BAUD: u32 = 115_200;
const ROW_PAUSE: Duration = Duration::from_millis(10);
const STATUS_POLL: Duration = Duration::from_millis(300);
const PAGE_TIMEOUT: Duration = Duration::from_secs(90);

/// Opens a link for a connection. Replaceable for tests.
pub type LinkFactory = Arc<dyn Fn(&Connection) -> Result<Box<dyn Link>, DriverError> + Send + Sync>;

fn default_links() -> LinkFactory {
    Arc::new(|c: &Connection| match c {
        #[cfg(unix)]
        Connection::Serial { path, baud } => link::serial::SerialLink::open(path, baud.unwrap_or(BAUD))
            .map(|l| Box::new(l) as Box<dyn Link>)
            .map_err(|e| DriverError::Offline(format!("{path}: {e}"))),
        #[cfg(all(feature = "ble", target_os = "linux"))]
        Connection::Ble { address } => ble::BleLink::new(address).map(|l| Box::new(l) as Box<dyn Link>),
        other => Err(DriverError::Unsupported(format!("connection {} not supported by {NAME}", other.address()))),
    })
}

#[cfg(all(feature = "ble", target_os = "linux"))]
pub mod ble;

/// Serial numbers learnt per connection address (discovery must not probe a port a device holds open).
#[derive(Default)]
struct Shared {
    serials: HashMap<String, String>,
    open: std::collections::HashSet<String>,
}

pub struct NiimbotDriver {
    links: LinkFactory,
    shared: Arc<Mutex<Shared>>,
}

impl Default for NiimbotDriver {
    fn default() -> Self {
        NiimbotDriver { links: default_links(), shared: Default::default() }
    }
}

impl NiimbotDriver {
    pub fn with_links(links: LinkFactory) -> Self {
        NiimbotDriver { links, shared: Default::default() }
    }
}

#[async_trait]
impl Driver for NiimbotDriver {
    fn name(&self) -> &'static str {
        NAME
    }

    async fn discover(&self, cfg: &DiscoveryConfig) -> Vec<Discovered> {
        let mut out = Vec::new();
        if cfg.serial {
            for path in serial_ports() {
                let conn = Connection::Serial { path: path.clone(), baud: Some(BAUD) };
                let addr = conn.address();
                let known = {
                    let s = self.shared.lock().unwrap();
                    s.serials.get(&addr).cloned().map(Some).or_else(|| s.open.contains(&addr).then_some(None))
                };
                let serial = match known {
                    Some(s) => s,
                    None => match probe(&self.links, &conn).await {
                        Ok(id) => {
                            if let Some(s) = &id.serial {
                                self.shared.lock().unwrap().serials.insert(addr.clone(), s.clone());
                            }
                            id.serial
                        }
                        Err(e) => {
                            debug!(port = %path, error = %e, "not a usable B1");
                            continue;
                        }
                    },
                };
                out.push(Discovered { local_id: addr, driver: NAME.into(), model: "NIIMBOT B1".into(), serial, connection: conn });
            }
        }
        #[cfg(all(feature = "ble", target_os = "linux"))]
        if cfg.ble {
            out.extend(ble::discover(&self.shared_serials()).await);
        }
        out
    }

    async fn open(&self, conn: &Connection) -> Result<Box<dyn Device>, DriverError> {
        match conn {
            Connection::Serial { .. } | Connection::Ble { .. } => {}
            other => return Err(DriverError::Unsupported(format!("connection {} not supported by {NAME}", other.address()))),
        }
        Ok(Box::new(NiimbotDevice { conn: conn.clone(), links: self.links.clone(), shared: self.shared.clone(), link: None, identity: None }))
    }
}

impl NiimbotDriver {
    #[allow(dead_code)]
    fn shared_serials(&self) -> HashMap<String, String> {
        self.shared.lock().unwrap().serials.clone()
    }
}

/// `/dev/ttyACM*` whose USB device has the NIIMBOT vendor id (sysfs, no I/O on other ports).
fn serial_ports() -> Vec<String> {
    let mut out = Vec::new();
    let Ok(dir) = std::fs::read_dir("/sys/class/tty") else { return out };
    for e in dir.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("ttyACM") {
            continue;
        }
        // /sys/class/tty/ttyACM0/device → USB interface; its parent holds idVendor
        let vid = std::fs::read_to_string(e.path().join("device/../idVendor")).unwrap_or_default();
        if u16::from_str_radix(vid.trim(), 16).ok() == Some(VENDOR_ID) {
            out.push(format!("/dev/{name}"));
        }
    }
    out.sort();
    out
}

async fn probe(links: &LinkFactory, conn: &Connection) -> Result<Identity, DriverError> {
    let mut c = Conn::new((links)(conn)?);
    handshake(&mut c).await?;
    identify(&mut c).await
}

fn io_err(e: ConnError) -> DriverError {
    match e {
        ConnError::Io(e) => DriverError::Io(e.to_string()),
        other => DriverError::Offline(other.to_string()),
    }
}

/// Steps 1–3: connect (3 tries, 300 ms apart), heartbeat `A5`, model check (must be B1).
async fn handshake(c: &mut Conn) -> Result<(), DriverError> {
    let mut ok = false;
    for attempt in 0..3 {
        c.send_raw(&proto::connect(c.is_serial())).await.map_err(io_err)?;
        match c.expect(0xC2, 0xC1, Duration::from_millis(600)).await {
            Ok(_) => {
                ok = true;
                break;
            }
            Err(ConnError::Io(e)) => return Err(DriverError::Io(e.to_string())),
            Err(e) => debug!(attempt, error = %e, "connect not answered"),
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    if !ok {
        return Err(DriverError::Offline("B1 antwortet nicht auf Verbinden".into()));
    }
    let _ = c.request(&Packet::new(0xA5, &[0x01])).await;
    let model = c.request(&proto::info(inf::DEVICE_TYPE)).await.map_err(io_err)?;
    match proto::parse_model(&model) {
        Some(proto::MODEL_B1) => Ok(()),
        Some(m) => Err(DriverError::Unsupported(format!("NIIMBOT-Modell {m} wird nicht unterstützt (nur B1 = 4096)"))),
        None => Err(DriverError::Offline("Modell nicht lesbar".into())),
    }
}

async fn identify(c: &mut Conn) -> Result<Identity, DriverError> {
    let serial = c.request(&proto::info(inf::SERIAL)).await.ok().map(|p| String::from_utf8_lossy(&p.data).trim().to_string()).filter(|s| !s.is_empty());
    let firmware = c.request(&proto::info(inf::SOFT_VERSION)).await.ok().and_then(|p| proto::parse_version(&p));
    Ok(Identity { model: "NIIMBOT B1".into(), serial, firmware })
}

pub struct NiimbotDevice {
    conn: Connection,
    links: LinkFactory,
    shared: Arc<Mutex<Shared>>,
    link: Option<Conn>,
    identity: Option<Identity>,
}

impl Drop for NiimbotDevice {
    fn drop(&mut self) {
        if self.link.is_some() {
            self.shared.lock().unwrap().open.remove(&self.conn.address());
        }
    }
}

impl NiimbotDevice {
    async fn ensure(&mut self) -> Result<&mut Conn, DriverError> {
        if self.link.is_none() {
            let mut c = Conn::new((self.links)(&self.conn)?);
            handshake(&mut c).await?;
            let id = identify(&mut c).await?;
            let mut s = self.shared.lock().unwrap();
            s.open.insert(self.conn.address());
            if let Some(serial) = &id.serial {
                s.serials.insert(self.conn.address(), serial.clone());
            }
            drop(s);
            info!(connection = %self.conn.address(), serial = ?id.serial, firmware = ?id.firmware, "B1 connected");
            self.identity = Some(id);
            self.link = Some(c);
        }
        Ok(self.link.as_mut().unwrap())
    }

    fn drop_link(&mut self) {
        if self.link.take().is_some() {
            self.shared.lock().unwrap().open.remove(&self.conn.address());
        }
    }

    async fn print_pages(&mut self, pages: &[MonoBitmap], sequence: &[usize], settings: &JsonMap, progress: &dyn ProgressSink) -> Result<PrintOutcome, PrintError> {
        let density = settings.get("density").and_then(Value::as_u64).unwrap_or(3).clamp(1, 5) as u8;
        let label_type = match settings.get("labelType").and_then(Value::as_str) {
            Some("mark") => 2,
            Some("continuous") => 3,
            _ => 1,
        };
        let safe = |code: &str, msg: String| PrintError { labels_done: 0, bytes_sent: 0, safe: true, code: code.into(), message: msg };
        for &i in sequence {
            let p = pages.get(i).ok_or_else(|| safe("invalid_page", format!("page {i} missing")))?;
            if p.width_dots == 0 || p.width_dots > proto::MAX_WIDTH || p.height_dots == 0 || p.height_dots > u16::MAX as u32 {
                return Err(safe("invalid_page", format!("Seite {}×{} Dots passt nicht auf den B1 (max. {} Dots breit)", p.width_dots, p.height_dots, proto::MAX_WIDTH)));
            }
        }
        if sequence.len() > u16::MAX as usize {
            return Err(safe("invalid_page", "zu viele Seiten".into()));
        }
        // steps 1–7: errors are safe (nothing printed yet)
        let c = match self.ensure().await {
            Ok(c) => c,
            Err(e) => return Err(safe(e.code(), e.to_string())),
        };
        let pre = async {
            c.request(&proto::heartbeat(4)).await?;
            c.confirm(&proto::set_density(density)).await?;
            c.confirm(&proto::set_label_type(label_type)).await?;
            Ok::<_, ConnError>(())
        };
        if let Err(e) = pre.await {
            self.drop_link();
            return Err(safe("printer_error", e.to_string()));
        }
        let c = self.link.as_mut().unwrap();
        let start_bytes = c.bytes_sent;
        // step 8: from here on the job is not safe any more
        if let Err(e) = c.confirm(&proto::print_start(sequence.len() as u16)).await {
            // a rejected print start printed nothing; a timeout is uncertain
            let safe_now = matches!(e, ConnError::Rejected(_));
            self.drop_link();
            return Err(PrintError { labels_done: 0, bytes_sent: 0, safe: safe_now, code: "printer_error".into(), message: e.to_string() });
        }
        let mut done: u32 = 0;
        let result: Result<(), ConnError> = async {
            for (n, &i) in sequence.iter().enumerate() {
                let p = &pages[i];
                c.confirm(&proto::page_start()).await?;
                c.confirm(&proto::page_size(p.height_dots as u16, p.width_dots as u16)).await?;
                for row in proto::encode_rows(p.width_dots, p.height_dots, p.stride, &p.data) {
                    c.send(&row).await?;
                    tokio::time::sleep(ROW_PAUSE).await;
                }
                c.confirm(&proto::page_end()).await?;
                // wait until the printer reports the page as printed (device confirmation)
                let want = (n + 1) as u16;
                let t0 = tokio::time::Instant::now();
                loop {
                    let st = c.request(&proto::print_status()).await?;
                    // 10-byte answers carry an error code at byte 6 (as in niimbluelib's parser)
                    if st.data.len() == 10 && st.data[6] != 0 {
                        return Err(ConnError::PrinterError(st.data[6]));
                    }
                    let printed = st.u16_at(0).unwrap_or(0);
                    if printed as u32 > done {
                        done = printed.min(want) as u32;
                        progress.progress(done, c.bytes_sent - start_bytes, Confirmation::Device);
                    }
                    if printed >= want {
                        break;
                    }
                    if t0.elapsed() > PAGE_TIMEOUT {
                        return Err(ConnError::Timeout(0xA3));
                    }
                    tokio::time::sleep(STATUS_POLL).await;
                }
            }
            // step 10: end only after everything is printed (ending early cuts the label)
            c.confirm(&proto::print_end()).await?;
            Ok(())
        }
        .await;
        let bytes = c.bytes_sent - start_bytes;
        match result {
            Ok(()) => Ok(PrintOutcome { labels_done: done, bytes_sent: bytes, confirmation: Confirmation::Device }),
            Err(e) => {
                warn!(error = %e, labels_done = done, "B1 print failed after start");
                self.drop_link();
                Err(PrintError { labels_done: done, bytes_sent: bytes, safe: false, code: "printer_error".into(), message: e.to_string() })
            }
        }
    }
}

/// Test pattern: 40 × 25 mm frame with diagonal and centre block (fits common B1 rolls).
pub fn test_pattern() -> MonoBitmap {
    let (w, h) = (320u32, 200u32);
    let mut b = MonoBitmap::new(w, h, 203);
    for y in 0..h {
        for x in 0..w {
            let frame = x < 3 || y < 3 || x >= w - 3 || y >= h - 3;
            let diag = (x as i64 * h as i64 / w as i64 - y as i64).abs() <= 1;
            let block = (140..180).contains(&x) && (80..120).contains(&y);
            if frame || diag || block {
                b.set(x, y, true);
            }
        }
    }
    b
}

#[async_trait]
impl Device for NiimbotDevice {
    async fn identify(&mut self) -> Result<Identity, DriverError> {
        self.ensure().await?;
        Ok(self.identity.clone().unwrap())
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            dpi: 203,
            print_width_dots: proto::MAX_WIDTH,
            max_length_dots: None,
            accepts: vec![Accepts::Raster],
            media_alignment: MediaAlignment::Center,
            thermal_transfer: false,
            cutter: false,
            peeler: false,
            device_confirmation: true,
            status_query: true,
            odometer: false,
            battery: true,
        }
    }

    fn settings_schema(&self) -> JsonMap {
        let v = json!({
            "type": "object",
            "properties": {
                "density": { "type": "integer", "minimum": 1, "maximum": 5, "default": 3, "title": "Druckdichte", "x-scope": "job", "x-group": "Druckqualität" },
                "labelType": { "type": "string", "enum": ["gap", "mark", "continuous"], "x-enumLabels": ["Lücke", "Schwarzmarke", "Endlos"], "default": "gap", "title": "Etikettentyp", "x-scope": "job", "x-group": "Medium" }
            }
        });
        v.as_object().unwrap().clone()
    }

    fn actions(&self) -> Vec<ActionDescriptor> {
        vec![ActionDescriptor { id: "test_pattern".into(), label: "Testmuster".into(), dangerous: None, description: Some("Druckt ein Etikett mit Rahmen (40 × 25 mm)".into()) }]
    }

    async fn status(&mut self) -> Result<PrinterStatus, DriverError> {
        let c = match self.ensure().await {
            Ok(c) => c,
            Err(DriverError::Unsupported(m)) => return Err(DriverError::Unsupported(m)),
            Err(_) => {
                self.drop_link();
                return Ok(PrinterStatus::simple(PrinterState::Offline));
            }
        };
        let hb = c.request(&proto::heartbeat(1)).await;
        let battery = c.request(&proto::info(inf::BATTERY)).await.ok().and_then(|p| proto::parse_battery(&p));
        let hb = match hb {
            Ok(p) => proto::parse_heartbeat(&p),
            Err(ConnError::Io(_)) | Err(ConnError::Timeout(_)) => {
                self.drop_link();
                return Ok(PrinterStatus::simple(PrinterState::Offline));
            }
            Err(_) => None,
        };
        let mut st = PrinterStatus::simple(PrinterState::Ready);
        if let Some(hb) = hb {
            if hb.lid_open {
                st.conditions.push(Condition { code: ConditionCode::CoverOpen, severity: Severity::Error, message: None });
            }
            if hb.paper_out {
                st.conditions.push(Condition { code: ConditionCode::PaperOut, severity: Severity::Error, message: None });
            }
        }
        if let Some(b) = battery {
            if b <= 25.0 {
                st.conditions.push(Condition { code: ConditionCode::BatteryLow, severity: Severity::Warning, message: None });
            }
            st.battery_percent = Some(b);
        }
        if st.conditions.iter().any(|c| c.severity == Severity::Error) {
            st.state = PrinterState::Attention;
        }
        st.firmware = self.identity.as_ref().and_then(|i| i.firmware.clone());
        Ok(st)
    }

    async fn read_settings(&mut self) -> Result<SettingsSnapshot, DriverError> {
        // only job-scoped settings: nothing stored on the device
        Ok(SettingsSnapshot { values: JsonMap::new(), raw: None })
    }

    async fn apply_settings(&mut self, values: &JsonMap, _persist: bool) -> Result<ApplyOutcome, DriverError> {
        if values.is_empty() {
            return Ok(ApplyOutcome { state: ApplyState::Applied, readback: JsonMap::new(), persisted: Persisted::NotRequested, mismatches: vec![], error: None });
        }
        Err(DriverError::Unsupported("der B1 hat nur auftragsbezogene Einstellungen (Dichte, Etikettentyp)".into()))
    }

    async fn print(&mut self, job: &PrintPayload, progress: &dyn ProgressSink) -> Result<PrintOutcome, PrintError> {
        match &job.kind {
            PrintKind::Raster { pages, sequence, .. } => self.print_pages(pages, sequence, &job.job_settings, progress).await,
            PrintKind::Raw { .. } => Err(PrintError { labels_done: 0, bytes_sent: 0, safe: true, code: "unsupported".into(), message: "Raw-Jobs werden vom B1 nicht unterstützt".into() }),
        }
    }

    async fn run_action(&mut self, action: &str, _params: &JsonMap) -> Result<ActionOutcome, DriverError> {
        match action {
            "test_pattern" => {
                struct Silent;
                impl ProgressSink for Silent {
                    fn progress(&self, _: u32, _: u64, _: Confirmation) {}
                }
                let out = self.print_pages(&[test_pattern()], &[0], &JsonMap::new(), &Silent).await.map_err(|e| DriverError::Io(e.to_string()))?;
                Ok(ActionOutcome { ok: true, message: Some(format!("{} Etikett gedruckt", out.labels_done)), data: None })
            }
            other => Err(DriverError::Unsupported(format!("action {other}"))),
        }
    }
}

#[cfg(test)]
mod tests;
