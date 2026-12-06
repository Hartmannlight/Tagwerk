//! Driver interface (spec 8.1) and the built-in drivers: `virtual`, `zebra-zpl`, `niimbot-b1`.

use async_trait::async_trait;
use serde_json::Value;
use tagwerk_protocol::{ActionDescriptor, ApplyState, Capabilities, CapabilityOverrides, Confirmation, Connection, JsonMap, Persisted, PrinterStatus};

pub mod niimbot;
pub mod virtual_printer;
pub mod zebra;

pub use niimbot::NiimbotDriver;
pub use virtual_printer::VirtualDriver;
pub use zebra::ZebraDriver;

/// 1-bit raster: 1 = black, MSB = leftmost pixel, row 0 = leading edge (spec 4.2).
#[derive(Debug, Clone, PartialEq)]
pub struct MonoBitmap {
    pub width_dots: u32,
    pub height_dots: u32,
    pub dpi: u32,
    pub stride: u32,
    pub data: Vec<u8>,
}

impl MonoBitmap {
    pub fn new(width_dots: u32, height_dots: u32, dpi: u32) -> Self {
        let stride = width_dots.div_ceil(8);
        MonoBitmap { width_dots, height_dots, dpi, stride, data: vec![0; (stride * height_dots) as usize] }
    }
    pub fn from_data(width_dots: u32, height_dots: u32, dpi: u32, data: Vec<u8>) -> Result<Self, String> {
        let stride = width_dots.div_ceil(8);
        if data.len() != (stride * height_dots) as usize {
            return Err(format!("bitmap data has {} bytes, expected {}", data.len(), stride * height_dots));
        }
        Ok(MonoBitmap { width_dots, height_dots, dpi, stride, data })
    }
    pub fn get(&self, x: u32, y: u32) -> bool {
        let b = self.data[(y * self.stride + x / 8) as usize];
        b & (0x80 >> (x % 8)) != 0
    }
    pub fn set(&mut self, x: u32, y: u32, black: bool) {
        let i = (y * self.stride + x / 8) as usize;
        if black {
            self.data[i] |= 0x80 >> (x % 8);
        } else {
            self.data[i] &= !(0x80 >> (x % 8));
        }
    }
}

#[derive(Debug, Clone)]
pub enum PrintKind {
    Raster { dpi: u32, pages: Vec<MonoBitmap>, sequence: Vec<usize> },
    Raw { bytes: Vec<u8> },
}

#[derive(Debug, Clone)]
pub struct PrintPayload {
    pub kind: PrintKind,
    pub job_settings: JsonMap,
}

impl PrintPayload {
    pub fn label_count(&self) -> u32 {
        match &self.kind {
            PrintKind::Raster { sequence, .. } => sequence.len() as u32,
            PrintKind::Raw { .. } => 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PrintOutcome {
    pub labels_done: u32,
    pub bytes_sent: u64,
    pub confirmation: Confirmation,
}

/// `safe = true` only if certainly no (further) label was printed (spec 7.5).
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{code}: {message}")]
pub struct PrintError {
    pub labels_done: u32,
    pub bytes_sent: u64,
    pub safe: bool,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum DriverError {
    #[error("device offline: {0}")]
    Offline(String),
    #[error("unsupported: {0}")]
    Unsupported(String),
    #[error("invalid value: {0}")]
    Invalid(String),
    #[error("io error: {0}")]
    Io(String),
}

impl DriverError {
    pub fn code(&self) -> &'static str {
        match self {
            DriverError::Offline(_) => "printer_offline",
            DriverError::Unsupported(_) => "unsupported",
            DriverError::Invalid(_) => "invalid_value",
            DriverError::Io(_) => "io_error",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Identity {
    pub model: String,
    pub serial: Option<String>,
    pub firmware: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Discovered {
    pub local_id: String,
    pub driver: String,
    pub model: String,
    pub serial: Option<String>,
    pub connection: Connection,
}

#[derive(Debug, Clone, Default)]
pub struct DiscoveryConfig {
    pub usb: bool,
    pub serial: bool,
    pub ble: bool,
    /// virtual devices to expose (local sidecar: ["test"])
    pub virtual_devices: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct SettingsSnapshot {
    pub values: JsonMap,
    pub raw: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ApplyOutcome {
    pub state: ApplyState,
    pub readback: JsonMap,
    pub persisted: Persisted,
    pub mismatches: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ActionOutcome {
    pub ok: bool,
    pub message: Option<String>,
    pub data: Option<Value>,
}

/// Receives progress during a print. `disconnect_hub` is a test hook used by the virtual driver
/// (`disconnect_midway`) to drop the hub connection while the job continues.
pub trait ProgressSink: Send + Sync {
    fn progress(&self, labels_done: u32, bytes_sent: u64, confirmation: Confirmation);
    fn disconnect_hub(&self) {}
}

#[async_trait]
pub trait Driver: Send + Sync {
    fn name(&self) -> &'static str;
    fn version(&self) -> &'static str {
        env!("CARGO_PKG_VERSION")
    }
    async fn discover(&self, cfg: &DiscoveryConfig) -> Vec<Discovered>;
    async fn open(&self, conn: &Connection) -> Result<Box<dyn Device>, DriverError>;
}

#[async_trait]
pub trait Device: Send {
    async fn identify(&mut self) -> Result<Identity, DriverError>;
    fn capabilities(&self) -> Capabilities;
    fn settings_schema(&self) -> JsonMap;
    fn actions(&self) -> Vec<ActionDescriptor>;
    async fn status(&mut self) -> Result<PrinterStatus, DriverError>;
    async fn read_settings(&mut self) -> Result<SettingsSnapshot, DriverError>;
    async fn apply_settings(&mut self, values: &JsonMap, persist: bool) -> Result<ApplyOutcome, DriverError>;
    async fn print(&mut self, job: &PrintPayload, progress: &dyn ProgressSink) -> Result<PrintOutcome, PrintError>;
    async fn run_action(&mut self, action: &str, params: &JsonMap) -> Result<ActionOutcome, DriverError>;
    /// Admin overrides (spec 8.2) the driver must honour when printing (e.g. `mediaAlignment`, head width).
    fn set_capability_overrides(&mut self, _overrides: Option<&CapabilityOverrides>) {}
}

/// All drivers compiled into this node.
pub fn registry(data_dir: Option<std::path::PathBuf>) -> Vec<Box<dyn Driver>> {
    vec![Box::new(VirtualDriver::new(data_dir)), Box::new(ZebraDriver), Box::new(NiimbotDriver::default())]
}
