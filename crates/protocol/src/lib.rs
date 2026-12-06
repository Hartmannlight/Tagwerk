//! Node protocol `tagwerk.node.v1` (spec 07). Mirrors `packages/protocol` (Zod is the source);
//! the shared fixtures in `packages/protocol/fixtures` are round-tripped by the tests.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const PROTOCOL_VERSION: u32 = 1;
pub const SUBPROTOCOL: &str = "tagwerk.node.v1";
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

pub type JsonMap = Map<String, Value>;

// ------------------------------------------------------------------------------------------------
// Shared types (spec 7.5, 8.2, 8.3)

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Connection {
    #[serde(rename_all = "camelCase")]
    Usb {
        vendor_id: u32,
        product_id: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        serial: Option<String>,
    },
    Chardev { path: String },
    Serial {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        baud: Option<u32>,
    },
    Ble { address: String },
    Tcp { host: String, port: u16 },
    Virtual { name: String },
}

impl Connection {
    /// Stable address used for identity keys and local ids.
    pub fn address(&self) -> String {
        match self {
            Connection::Usb { vendor_id, product_id, serial } => match serial {
                Some(s) => format!("usb:{vendor_id}:{product_id}:{s}"),
                None => format!("usb:{vendor_id}:{product_id}"),
            },
            Connection::Chardev { path } => format!("chardev:{path}"),
            Connection::Serial { path, .. } => format!("serial:{path}"),
            Connection::Ble { address } => format!("ble:{address}"),
            Connection::Tcp { host, port } => format!("tcp:{host}:{port}"),
            Connection::Virtual { name } => format!("virtual:{name}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Accepts {
    Raster,
    Zpl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaAlignment {
    Left,
    Center,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub dpi: u32,
    pub print_width_dots: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length_dots: Option<u32>,
    pub accepts: Vec<Accepts>,
    pub media_alignment: MediaAlignment,
    pub thermal_transfer: bool,
    pub cutter: bool,
    pub peeler: bool,
    pub device_confirmation: bool,
    pub status_query: bool,
    pub odometer: bool,
    pub battery: bool,
}

/// Partial capabilities (admin overrides, spec 8.2).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dpi: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub print_width_dots: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length_dots: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepts: Option<Vec<Accepts>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_alignment: Option<MediaAlignment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thermal_transfer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cutter: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peeler: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_confirmation: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_query: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub odometer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub battery: Option<bool>,
}

impl Capabilities {
    pub fn with_overrides(&self, o: &CapabilityOverrides) -> Capabilities {
        Capabilities {
            dpi: o.dpi.unwrap_or(self.dpi),
            print_width_dots: o.print_width_dots.unwrap_or(self.print_width_dots),
            max_length_dots: o.max_length_dots.or(self.max_length_dots),
            accepts: o.accepts.clone().unwrap_or_else(|| self.accepts.clone()),
            media_alignment: o.media_alignment.unwrap_or(self.media_alignment),
            thermal_transfer: o.thermal_transfer.unwrap_or(self.thermal_transfer),
            cutter: o.cutter.unwrap_or(self.cutter),
            peeler: o.peeler.unwrap_or(self.peeler),
            device_confirmation: o.device_confirmation.unwrap_or(self.device_confirmation),
            status_query: o.status_query.unwrap_or(self.status_query),
            odometer: o.odometer.unwrap_or(self.odometer),
            battery: o.battery.unwrap_or(self.battery),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrinterState {
    Ready,
    Printing,
    Paused,
    Attention,
    Offline,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionCode {
    PaperOut,
    RibbonOut,
    HeadOpen,
    Paused,
    BufferFull,
    HeadTooHot,
    HeadTooCold,
    CoverOpen,
    BatteryLow,
    CommunicationError,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Condition {
    pub code: ConditionCode,
    pub severity: Severity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Odometer {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length_mm: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterStatus {
    pub state: PrinterState,
    pub conditions: Vec<Condition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub battery_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub odometer: Option<Odometer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub firmware: Option<String>,
}

impl PrinterStatus {
    pub fn simple(state: PrinterState) -> Self {
        PrinterStatus { state, conditions: vec![], battery_percent: None, odometer: None, firmware: None }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionDescriptor {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dangerous: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Confirmation {
    Transport,
    Device,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InflightState {
    Started,
    Completed,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InflightReport {
    pub job_id: String,
    pub attempt_id: String,
    pub printer_id: String,
    pub state: InflightState,
    pub labels_done: u32,
    pub bytes_sent: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation: Option<Confirmation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedPrinter {
    pub printer_id: String,
    pub driver: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_id: Option<String>,
    pub connection: Connection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desired_status_interval_sec: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability_overrides: Option<CapabilityOverrides>,
}

// ------------------------------------------------------------------------------------------------
// Payloads

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Platform {
    pub os: String,
    pub arch: String,
    pub hostname: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DriverInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub protocol: u32,
    pub node_version: String,
    pub platform: Platform,
    pub drivers: Vec<DriverInfo>,
    pub inflight: Vec<InflightReport>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Welcome {
    pub node_id: String,
    pub hub_version: String,
    pub server_time: String,
    pub status_interval_sec: u32,
    pub printers: Vec<AttachedPrinter>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Empty {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterDiscovered {
    pub local_id: String,
    pub driver: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub serial: Option<String>,
    pub connection: Connection,
    pub capabilities: Capabilities,
    pub settings_schema: JsonMap,
    pub actions: Vec<ActionDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalIdRef {
    pub local_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterRef {
    pub printer_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterStatusMsg {
    pub printer_id: String,
    pub status: PrinterStatus,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterCapabilitiesMsg {
    pub printer_id: String,
    pub capabilities: Capabilities,
    pub settings_schema: JsonMap,
    pub actions: Vec<ActionDescriptor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobKind {
    Raster,
    Raw,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferPage {
    pub hash: String,
    pub width_dots: u32,
    pub height_dots: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sensing {
    Gap,
    Mark,
    Continuous,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaHint {
    pub sensing: Sensing,
    pub width_mm: f64,
    pub length_mm: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobOffer {
    pub job_id: String,
    pub attempt_id: String,
    pub printer_id: String,
    pub kind: JobKind,
    pub dpi: u32,
    pub pages: Vec<OfferPage>,
    pub sequence: Vec<u32>,
    pub media_hint: MediaHint,
    pub job_settings: JsonMap,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRef {
    pub job_id: String,
    pub attempt_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RejectCode {
    Busy,
    PrinterOffline,
    Unsupported,
    InvalidPayload,
    NotAttached,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRejected {
    pub job_id: String,
    pub attempt_id: String,
    pub code: RejectCode,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    pub job_id: String,
    pub attempt_id: String,
    pub labels_done: u32,
    pub confirmation: Confirmation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCompleted {
    pub job_id: String,
    pub attempt_id: String,
    pub labels_done: u32,
    pub bytes_sent: u64,
    pub confirmation: Confirmation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobFailed {
    pub job_id: String,
    pub attempt_id: String,
    pub labels_done: u32,
    pub bytes_sent: u64,
    pub safe: bool,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsValues {
    pub printer_id: String,
    pub values: JsonMap,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsApply {
    pub change_id: String,
    pub printer_id: String,
    pub values: JsonMap,
    pub persist: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyState {
    Applied,
    PartiallyApplied,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Persisted {
    NotRequested,
    SentVerified,
    SentUnverified,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsApplied {
    pub change_id: String,
    pub state: ApplyState,
    pub readback: JsonMap,
    pub persisted: Persisted,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mismatches: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionRun {
    pub action_id: String,
    pub printer_id: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<JsonMap>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub action_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

// ------------------------------------------------------------------------------------------------
// Messages

/// A typed message. Wire format: `{ "t": <type>, "id", "re"?, "p": <payload> }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", content = "p")]
pub enum Message {
    #[serde(rename = "hello")]
    Hello(Hello),
    #[serde(rename = "welcome")]
    Welcome(Welcome),
    #[serde(rename = "error")]
    Error(ErrorPayload),
    #[serde(rename = "ack")]
    Ack(Empty),
    #[serde(rename = "discover")]
    Discover(Empty),
    #[serde(rename = "printer.discovered")]
    PrinterDiscovered(PrinterDiscovered),
    #[serde(rename = "printer.gone")]
    PrinterGone(LocalIdRef),
    #[serde(rename = "printer.attach")]
    PrinterAttach(AttachedPrinter),
    #[serde(rename = "printer.detach")]
    PrinterDetach(PrinterRef),
    #[serde(rename = "printer.status")]
    PrinterStatus(PrinterStatusMsg),
    #[serde(rename = "printer.capabilities")]
    PrinterCapabilities(PrinterCapabilitiesMsg),
    #[serde(rename = "job.offer")]
    JobOffer(JobOffer),
    #[serde(rename = "job.accepted")]
    JobAccepted(JobRef),
    #[serde(rename = "job.rejected")]
    JobRejected(JobRejected),
    #[serde(rename = "job.started")]
    JobStarted(JobRef),
    #[serde(rename = "job.progress")]
    JobProgress(JobProgress),
    #[serde(rename = "job.completed")]
    JobCompleted(JobCompleted),
    #[serde(rename = "job.failed")]
    JobFailed(JobFailed),
    #[serde(rename = "job.cancel")]
    JobCancel(JobRef),
    #[serde(rename = "job.canceled")]
    JobCanceled(JobRef),
    #[serde(rename = "job.cancel_rejected")]
    JobCancelRejected(JobRef),
    #[serde(rename = "settings.read")]
    SettingsRead(PrinterRef),
    #[serde(rename = "settings.values")]
    SettingsValues(SettingsValues),
    #[serde(rename = "settings.apply")]
    SettingsApply(SettingsApply),
    #[serde(rename = "settings.applied")]
    SettingsApplied(SettingsApplied),
    #[serde(rename = "action.run")]
    ActionRun(ActionRun),
    #[serde(rename = "action.result")]
    ActionResult(ActionResult),
}

impl Message {
    pub fn type_name(&self) -> &'static str {
        match self {
            Message::Hello(_) => "hello",
            Message::Welcome(_) => "welcome",
            Message::Error(_) => "error",
            Message::Ack(_) => "ack",
            Message::Discover(_) => "discover",
            Message::PrinterDiscovered(_) => "printer.discovered",
            Message::PrinterGone(_) => "printer.gone",
            Message::PrinterAttach(_) => "printer.attach",
            Message::PrinterDetach(_) => "printer.detach",
            Message::PrinterStatus(_) => "printer.status",
            Message::PrinterCapabilities(_) => "printer.capabilities",
            Message::JobOffer(_) => "job.offer",
            Message::JobAccepted(_) => "job.accepted",
            Message::JobRejected(_) => "job.rejected",
            Message::JobStarted(_) => "job.started",
            Message::JobProgress(_) => "job.progress",
            Message::JobCompleted(_) => "job.completed",
            Message::JobFailed(_) => "job.failed",
            Message::JobCancel(_) => "job.cancel",
            Message::JobCanceled(_) => "job.canceled",
            Message::JobCancelRejected(_) => "job.cancel_rejected",
            Message::SettingsRead(_) => "settings.read",
            Message::SettingsValues(_) => "settings.values",
            Message::SettingsApply(_) => "settings.apply",
            Message::SettingsApplied(_) => "settings.applied",
            Message::ActionRun(_) => "action.run",
            Message::ActionResult(_) => "action.result",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Envelope {
    pub id: String,
    pub re: Option<String>,
    pub msg: Message,
}

#[derive(Debug, thiserror::Error)]
pub enum ParseError {
    #[error("invalid json: {0}")]
    InvalidJson(String),
    #[error("unknown message type {t}")]
    UnknownType { t: String, id: Option<String> },
    #[error("invalid payload for {t}: {message}")]
    InvalidPayload { t: String, id: Option<String>, message: String },
}

impl ParseError {
    pub fn code(&self) -> &'static str {
        match self {
            ParseError::InvalidJson(_) => "invalid_json",
            ParseError::UnknownType { .. } => "unknown_type",
            ParseError::InvalidPayload { .. } => "invalid_payload",
        }
    }
    pub fn id(&self) -> Option<&str> {
        match self {
            ParseError::InvalidJson(_) => None,
            ParseError::UnknownType { id, .. } | ParseError::InvalidPayload { id, .. } => id.as_deref(),
        }
    }
}

const KNOWN: &[&str] = &[
    "hello", "welcome", "error", "ack", "discover", "printer.discovered", "printer.gone", "printer.attach", "printer.detach", "printer.status",
    "printer.capabilities", "job.offer", "job.accepted", "job.rejected", "job.started", "job.progress", "job.completed", "job.failed",
    "job.cancel", "job.canceled", "job.cancel_rejected", "settings.read", "settings.values", "settings.apply", "settings.applied",
    "action.run", "action.result",
];

/// Parses a text frame. Unknown fields are ignored; unknown types are reported (spec 7.4).
pub fn parse(text: &str) -> Result<Envelope, ParseError> {
    let mut v: Value = serde_json::from_str(text).map_err(|e| ParseError::InvalidJson(e.to_string()))?;
    let obj = v.as_object_mut().ok_or_else(|| ParseError::InvalidJson("not an object".into()))?;
    let t = obj.get("t").and_then(Value::as_str).unwrap_or_default().to_string();
    let id = obj.get("id").and_then(Value::as_str).map(str::to_string);
    let re = obj.get("re").and_then(Value::as_str).map(str::to_string);
    if !KNOWN.contains(&t.as_str()) {
        return Err(ParseError::UnknownType { t, id });
    }
    let p = obj.remove("p").unwrap_or(Value::Object(Map::new()));
    let msg: Message = serde_json::from_value(serde_json::json!({ "t": t, "p": p }))
        .map_err(|e| ParseError::InvalidPayload { t: t.clone(), id: id.clone(), message: e.to_string() })?;
    let id = id.ok_or_else(|| ParseError::InvalidPayload { t: t.clone(), id: None, message: "missing id".into() })?;
    Ok(Envelope { id, re, msg })
}

/// Encodes a text frame.
pub fn encode(id: &str, re: Option<&str>, msg: &Message) -> String {
    let mut v = serde_json::to_value(msg).expect("message serializes");
    let obj = v.as_object_mut().expect("object");
    obj.insert("id".into(), Value::String(id.to_string()));
    if let Some(re) = re {
        obj.insert("re".into(), Value::String(re.to_string()));
    }
    serde_json::to_string(&v).expect("json")
}

// ------------------------------------------------------------------------------------------------
// Binary frames: [u32 BE header length][JSON header][payload]

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryHeader {
    pub t: String,
    pub job_id: String,
    pub attempt_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    pub encoding: String,
}

#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("frame too short")]
    TooShort,
    #[error("invalid header: {0}")]
    Header(String),
}

pub fn decode_binary(frame: &[u8]) -> Result<(BinaryHeader, &[u8]), FrameError> {
    if frame.len() < 4 {
        return Err(FrameError::TooShort);
    }
    let len = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
    if 4 + len > frame.len() {
        return Err(FrameError::TooShort);
    }
    let header: BinaryHeader = serde_json::from_slice(&frame[4..4 + len]).map_err(|e| FrameError::Header(e.to_string()))?;
    Ok((header, &frame[4 + len..]))
}

pub fn encode_binary(header: &BinaryHeader, payload: &[u8]) -> Vec<u8> {
    let h = serde_json::to_vec(header).expect("header");
    let mut out = Vec::with_capacity(4 + h.len() + payload.len());
    out.extend_from_slice(&(h.len() as u32).to_be_bytes());
    out.extend_from_slice(&h);
    out.extend_from_slice(payload);
    out
}
