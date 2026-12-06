//! Driver `virtual` (spec 8.7): for development, tests and demos.
//! Settings (x-scope device, held in the node): latencyMsPerLabel, behavior, confirmation, condition, dpi, printWidthDots.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tagwerk_protocol::{
    Accepts, ActionDescriptor, ApplyState, Capabilities, Condition, ConditionCode, Confirmation, Connection, JsonMap, MediaAlignment, Persisted,
    PrinterState, PrinterStatus, Severity,
};

use crate::{
    ActionOutcome, ApplyOutcome, Device, Discovered, DiscoveryConfig, Driver, DriverError, Identity, MonoBitmap, PrintError, PrintKind, PrintOutcome,
    PrintPayload, ProgressSink, SettingsSnapshot,
};

pub const BEHAVIORS: &[&str] = &["ok", "reject_offline", "fail_before_start", "fail_midway_unknown", "fail_midway_safe", "slow", "disconnect_midway"];
const CONDITIONS: &[&str] = &["none", "paper_out", "ribbon_out", "head_open", "cover_open", "head_too_hot", "battery_low"];
const KEEP_PAGES: usize = 200;

#[derive(Debug, Clone)]
pub struct VirtualSettings {
    pub latency_ms_per_label: u64,
    pub behavior: String,
    pub confirmation: Confirmation,
    pub condition: String,
    pub dpi: u32,
    pub print_width_dots: u32,
}

impl Default for VirtualSettings {
    fn default() -> Self {
        VirtualSettings { latency_ms_per_label: 300, behavior: "ok".into(), confirmation: Confirmation::Device, condition: "none".into(), dpi: 203, print_width_dots: 832 }
    }
}

impl VirtualSettings {
    fn to_map(&self) -> JsonMap {
        let v = json!({
            "latencyMsPerLabel": self.latency_ms_per_label,
            "behavior": self.behavior,
            "confirmation": match self.confirmation { Confirmation::Device => "device", Confirmation::Transport => "transport" },
            "condition": self.condition,
            "dpi": self.dpi,
            "printWidthDots": self.print_width_dots,
        });
        v.as_object().unwrap().clone()
    }

    /// Validates and applies values; returns the keys that were rejected.
    fn apply(&mut self, values: &JsonMap) -> Vec<String> {
        let mut bad = vec![];
        for (k, v) in values {
            let ok = match k.as_str() {
                "latencyMsPerLabel" => v.as_u64().filter(|n| *n <= 60_000).map(|n| self.latency_ms_per_label = n).is_some(),
                "behavior" => v.as_str().filter(|s| BEHAVIORS.contains(s)).map(|s| self.behavior = s.to_string()).is_some(),
                "confirmation" => match v.as_str() {
                    Some("device") => {
                        self.confirmation = Confirmation::Device;
                        true
                    }
                    Some("transport") => {
                        self.confirmation = Confirmation::Transport;
                        true
                    }
                    _ => false,
                },
                "condition" => v.as_str().filter(|s| CONDITIONS.contains(s)).map(|s| self.condition = s.to_string()).is_some(),
                "dpi" => v.as_u64().filter(|n| *n == 203 || *n == 300).map(|n| self.dpi = n as u32).is_some(),
                "printWidthDots" => v.as_u64().filter(|n| (8..=4096).contains(n)).map(|n| self.print_width_dots = n as u32).is_some(),
                _ => false,
            };
            if !ok {
                bad.push(k.clone());
            }
        }
        bad
    }
}

/// Device state is shared per virtual name so settings survive re-opening (like a real device).
type Shared = Arc<Mutex<HashMap<String, VirtualSettings>>>;

pub struct VirtualDriver {
    data_dir: Option<PathBuf>,
    state: Shared,
}

impl VirtualDriver {
    pub fn new(data_dir: Option<PathBuf>) -> Self {
        VirtualDriver { data_dir, state: Arc::new(Mutex::new(HashMap::new())) }
    }
}

#[async_trait]
impl Driver for VirtualDriver {
    fn name(&self) -> &'static str {
        "virtual"
    }

    async fn discover(&self, cfg: &DiscoveryConfig) -> Vec<Discovered> {
        cfg.virtual_devices
            .iter()
            .map(|name| Discovered {
                local_id: format!("virtual:{name}"),
                driver: "virtual".into(),
                model: "Virtueller Drucker".into(),
                serial: None,
                connection: Connection::Virtual { name: name.clone() },
            })
            .collect()
    }

    async fn open(&self, conn: &Connection) -> Result<Box<dyn Device>, DriverError> {
        let Connection::Virtual { name } = conn else {
            return Err(DriverError::Unsupported("virtual driver needs a virtual connection".into()));
        };
        self.state.lock().unwrap().entry(name.clone()).or_default();
        Ok(Box::new(VirtualDevice { name: name.clone(), state: self.state.clone(), dir: self.data_dir.as_ref().map(|d| d.join("virtual").join(name)), printed: 0 }))
    }
}

pub struct VirtualDevice {
    name: String,
    state: Shared,
    dir: Option<PathBuf>,
    printed: u64,
}

impl VirtualDevice {
    fn settings(&self) -> VirtualSettings {
        self.state.lock().unwrap().get(&self.name).cloned().unwrap_or_default()
    }

    fn save_page(&self, bmp: &MonoBitmap, n: u64) {
        let Some(dir) = &self.dir else { return };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        let path = dir.join(format!("{n:08}.png"));
        if let Ok(f) = std::fs::File::create(&path) {
            let mut enc = png::Encoder::new(std::io::BufWriter::new(f), bmp.width_dots, bmp.height_dots);
            enc.set_color(png::ColorType::Grayscale);
            enc.set_depth(png::BitDepth::One);
            if let Ok(mut w) = enc.write_header() {
                // PNG 1-bit grayscale: 1 = white → invert our 1 = black
                let inv: Vec<u8> = bmp.data.iter().map(|b| !b).collect();
                let _ = w.write_image_data(&inv);
            }
        }
        // keep only the newest pages
        if let Ok(rd) = std::fs::read_dir(dir) {
            let mut files: Vec<_> = rd.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.extension().is_some_and(|x| x == "png" || x == "zpl")).collect();
            if files.len() > KEEP_PAGES {
                files.sort();
                for f in &files[..files.len() - KEEP_PAGES] {
                    let _ = std::fs::remove_file(f);
                }
            }
        }
    }
}

fn condition_of(name: &str) -> Option<Condition> {
    let code = match name {
        "paper_out" => ConditionCode::PaperOut,
        "ribbon_out" => ConditionCode::RibbonOut,
        "head_open" => ConditionCode::HeadOpen,
        "cover_open" => ConditionCode::CoverOpen,
        "head_too_hot" => ConditionCode::HeadTooHot,
        "battery_low" => ConditionCode::BatteryLow,
        _ => return None,
    };
    let severity = if matches!(code, ConditionCode::BatteryLow) { Severity::Warning } else { Severity::Error };
    Some(Condition { code, severity, message: Some("simuliert".into()) })
}

fn str_enum(values: &[&str], labels: &[&str], default: &str, title: &str, group: &str) -> Value {
    json!({ "type": "string", "enum": values, "x-enumLabels": labels, "default": default, "title": title, "x-scope": "device", "x-group": group })
}

#[async_trait]
impl Device for VirtualDevice {
    async fn identify(&mut self) -> Result<Identity, DriverError> {
        Ok(Identity { model: "Virtueller Drucker".into(), serial: None, firmware: Some(format!("virtual-{}", env!("CARGO_PKG_VERSION"))) })
    }

    fn capabilities(&self) -> Capabilities {
        let s = self.settings();
        Capabilities {
            dpi: s.dpi,
            print_width_dots: s.print_width_dots,
            max_length_dots: None,
            accepts: vec![Accepts::Raster, Accepts::Zpl],
            media_alignment: MediaAlignment::Left,
            thermal_transfer: false,
            cutter: false,
            peeler: false,
            device_confirmation: matches!(s.confirmation, Confirmation::Device),
            status_query: true,
            odometer: true,
            battery: false,
        }
    }

    fn settings_schema(&self) -> JsonMap {
        let v = json!({
            "type": "object",
            "properties": {
                "behavior": str_enum(BEHAVIORS, &["Normal", "Offline (ablehnen)", "Fehler vor Start", "Abbruch mittendrin (unklar)", "Abbruch mittendrin (sicher)", "Langsam (×10)", "Verbindungsabbruch mittendrin"], "ok", "Verhalten", "Simulation"),
                "latencyMsPerLabel": { "type": "integer", "minimum": 0, "maximum": 60000, "default": 300, "title": "Dauer je Etikett", "x-unit": "ms", "x-scope": "device", "x-group": "Simulation" },
                "confirmation": str_enum(&["device", "transport"], &["Gerät bestätigt", "nur Übertragung"], "device", "Bestätigung", "Simulation"),
                "condition": str_enum(CONDITIONS, &["keine", "Papier leer", "Farbband leer", "Kopf offen", "Deckel offen", "Kopf zu heiß", "Akku schwach"], "none", "Zustand simulieren", "Simulation"),
                "dpi": { "type": "integer", "enum": [203, 300], "default": 203, "title": "Auflösung", "x-unit": "dpi", "x-scope": "device", "x-group": "Druckqualität", "x-advanced": true },
                "printWidthDots": { "type": "integer", "minimum": 8, "maximum": 4096, "default": 832, "title": "Druckbreite", "x-unit": "dots", "x-scope": "device", "x-group": "Druckqualität", "x-advanced": true }
            }
        });
        v.as_object().unwrap().clone()
    }

    fn actions(&self) -> Vec<ActionDescriptor> {
        vec![ActionDescriptor { id: "test_label".into(), label: "Testetikett".into(), dangerous: None, description: Some("Protokolliert ein Testetikett".into()) }]
    }

    async fn status(&mut self) -> Result<PrinterStatus, DriverError> {
        let s = self.settings();
        let mut st = PrinterStatus::simple(if s.behavior == "reject_offline" { PrinterState::Offline } else { PrinterState::Ready });
        if let Some(c) = condition_of(&s.condition) {
            if c.severity == Severity::Error && st.state == PrinterState::Ready {
                st.state = PrinterState::Attention;
            }
            st.conditions.push(c);
        }
        st.odometer = Some(tagwerk_protocol::Odometer { labels: Some(self.printed as f64), length_mm: None });
        st.firmware = Some(format!("virtual-{}", env!("CARGO_PKG_VERSION")));
        Ok(st)
    }

    async fn read_settings(&mut self) -> Result<SettingsSnapshot, DriverError> {
        Ok(SettingsSnapshot { values: self.settings().to_map(), raw: None })
    }

    async fn apply_settings(&mut self, values: &JsonMap, persist: bool) -> Result<ApplyOutcome, DriverError> {
        let mut guard = self.state.lock().unwrap();
        let s = guard.entry(self.name.clone()).or_default();
        let bad = s.apply(values);
        let readback = s.to_map();
        let state = if bad.is_empty() {
            ApplyState::Applied
        } else if bad.len() < values.len() {
            ApplyState::PartiallyApplied
        } else {
            ApplyState::Failed
        };
        Ok(ApplyOutcome {
            state,
            readback,
            persisted: if persist { Persisted::SentVerified } else { Persisted::NotRequested },
            error: (!bad.is_empty()).then(|| format!("ungültige Werte: {}", bad.join(", "))),
            mismatches: bad,
        })
    }

    async fn print(&mut self, job: &PrintPayload, progress: &dyn ProgressSink) -> Result<PrintOutcome, PrintError> {
        let s = self.settings();
        let total = job.label_count();
        let fail = |done: u32, bytes: u64, safe: bool, code: &str, msg: &str| PrintError { labels_done: done, bytes_sent: bytes, safe, code: code.into(), message: msg.into() };
        if s.behavior == "reject_offline" {
            return Err(fail(0, 0, true, "printer_offline", "virtueller Drucker offline"));
        }
        if condition_of(&s.condition).is_some_and(|c| c.severity == Severity::Error) {
            return Err(fail(0, 0, true, &s.condition, "simulierter Gerätezustand"));
        }
        if s.behavior == "fail_before_start" {
            return Err(fail(0, 0, true, "device_error", "virtuell: Fehler vor dem ersten Byte"));
        }
        let latency = Duration::from_millis(if s.behavior == "slow" { s.latency_ms_per_label * 10 } else { s.latency_ms_per_label });
        let midway = if total > 1 { total / 2 } else { 0 };
        let mut bytes: u64 = 0;
        let mut done: u32 = 0;
        match &job.kind {
            PrintKind::Raw { bytes: raw } => {
                tokio::time::sleep(latency).await;
                if let Some(dir) = &self.dir {
                    let _ = std::fs::create_dir_all(dir);
                    let _ = std::fs::write(dir.join(format!("{:08}.zpl", self.printed)), raw);
                }
                self.printed += 1;
                progress.progress(1, raw.len() as u64, s.confirmation);
                Ok(PrintOutcome { labels_done: 1, bytes_sent: raw.len() as u64, confirmation: s.confirmation })
            }
            PrintKind::Raster { pages, sequence, .. } => {
                for (i, &page) in sequence.iter().enumerate() {
                    let i = i as u32;
                    if i == midway && i > 0 {
                        match s.behavior.as_str() {
                            "fail_midway_unknown" => return Err(fail(done, bytes, false, "communication_error", "virtuell: Verbindung zum Gerät mitten im Druck verloren")),
                            "fail_midway_safe" => return Err(fail(done, bytes, true, "paper_out", "virtuell: Papier leer, Gerät hat angehalten")),
                            "disconnect_midway" => progress.disconnect_hub(),
                            _ => {}
                        }
                    }
                    let bmp = &pages[page];
                    tokio::time::sleep(latency).await;
                    bytes += bmp.data.len() as u64;
                    self.save_page(bmp, self.printed);
                    self.printed += 1;
                    done = i + 1;
                    progress.progress(done, bytes, s.confirmation);
                }
                Ok(PrintOutcome { labels_done: done, bytes_sent: bytes, confirmation: s.confirmation })
            }
        }
    }

    async fn run_action(&mut self, action: &str, _params: &JsonMap) -> Result<ActionOutcome, DriverError> {
        match action {
            "test_label" => {
                self.printed += 1;
                Ok(ActionOutcome { ok: true, message: Some("Testetikett (virtuell) gedruckt".into()), data: None })
            }
            other => Err(DriverError::Unsupported(format!("Aktion {other} unbekannt"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    #[derive(Default)]
    struct Sink {
        last: AtomicU32,
        disconnected: AtomicBool,
    }
    impl ProgressSink for Sink {
        fn progress(&self, labels_done: u32, _b: u64, _c: Confirmation) {
            self.last.store(labels_done, Ordering::SeqCst);
        }
        fn disconnect_hub(&self) {
            self.disconnected.store(true, Ordering::SeqCst);
        }
    }

    fn job(n: usize) -> PrintPayload {
        PrintPayload { kind: PrintKind::Raster { dpi: 203, pages: vec![MonoBitmap::new(16, 4, 203)], sequence: vec![0; n] }, job_settings: JsonMap::new() }
    }

    async fn device(behavior: &str) -> Box<dyn Device> {
        let d = VirtualDriver::new(None);
        let mut dev = d.open(&Connection::Virtual { name: "t".into() }).await.unwrap();
        let mut m = JsonMap::new();
        m.insert("behavior".into(), json!(behavior));
        m.insert("latencyMsPerLabel".into(), json!(1));
        let out = dev.apply_settings(&m, false).await.unwrap();
        assert_eq!(out.state, ApplyState::Applied);
        dev
    }

    #[tokio::test]
    async fn ok_prints_all_labels() {
        let mut dev = device("ok").await;
        let sink = Sink::default();
        let r = dev.print(&job(3), &sink).await.unwrap();
        assert_eq!(r.labels_done, 3);
        assert_eq!(r.confirmation, Confirmation::Device);
        assert_eq!(sink.last.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn behaviours() {
        let sink = Sink::default();
        let e = device("fail_before_start").await.print(&job(4), &sink).await.unwrap_err();
        assert!(e.safe && e.labels_done == 0);
        let e = device("fail_midway_unknown").await.print(&job(4), &sink).await.unwrap_err();
        assert!(!e.safe);
        assert_eq!(e.labels_done, 2);
        let e = device("fail_midway_safe").await.print(&job(4), &sink).await.unwrap_err();
        assert!(e.safe);
        assert_eq!(e.labels_done, 2);
        let mut dev = device("reject_offline").await;
        assert_eq!(dev.status().await.unwrap().state, PrinterState::Offline);
        let sink2 = Sink::default();
        let r = device("disconnect_midway").await.print(&job(4), &sink2).await.unwrap();
        assert_eq!(r.labels_done, 4);
        assert!(sink2.disconnected.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn invalid_settings_are_reported() {
        let mut dev = device("ok").await;
        let mut m = JsonMap::new();
        m.insert("behavior".into(), json!("explode"));
        m.insert("dpi".into(), json!(300));
        let out = dev.apply_settings(&m, true).await.unwrap();
        assert_eq!(out.state, ApplyState::PartiallyApplied);
        assert_eq!(out.mismatches, vec!["behavior".to_string()]);
        assert_eq!(out.readback["dpi"], json!(300));
        assert_eq!(dev.capabilities().dpi, 300);
    }

    #[tokio::test]
    async fn condition_blocks_printing_safely() {
        let mut dev = device("ok").await;
        let mut m = JsonMap::new();
        m.insert("condition".into(), json!("paper_out"));
        dev.apply_settings(&m, false).await.unwrap();
        let st = dev.status().await.unwrap();
        assert_eq!(st.state, PrinterState::Attention);
        let e = dev.print(&job(1), &Sink::default()).await.unwrap_err();
        assert!(e.safe);
    }
}
