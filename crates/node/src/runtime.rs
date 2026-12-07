//! Node runtime: hub connection (reconnect, keepalive), printer workers (one task per printer, spec 8.1),
//! job execution with inflight markers. The node never queues: at most one job per printer.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tagwerk_drivers::{Device, Discovered, DiscoveryConfig, Driver, MonoBitmap, PrintKind, PrintPayload, ProgressSink};
use tagwerk_protocol::{
    self as proto, ActionResult, AttachedPrinter, Capabilities, Confirmation, DriverInfo, ErrorPayload, Hello, InflightReport, InflightState, JobCompleted,
    JobFailed, JobOffer, JobProgress, JobRef, JobRejected, Message, Platform, PrinterCapabilitiesMsg, PrinterDiscovered, PrinterStatusMsg, RejectCode,
    SettingsApplied, SettingsValues,
};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{debug, info, warn};

use crate::inflight::InflightStore;

pub const NODE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct RunConfig {
    pub ws_url: String,
    pub credential: String,
    /// pinned SHA-256 of the hub certificate (spec 7.3); None → system/webpki roots
    pub pin: Option<[u8; 32]>,
    pub data_dir: PathBuf,
    pub discovery: DiscoveryConfig,
    pub fixed: Vec<Discovered>,
}

pub fn now_iso() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let ms = d.subsec_millis();
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // civil from days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{ms:03}Z", rem / 3600, (rem % 3600) / 60, rem % 60)
}

pub fn hostname() -> String {
    std::env::var("TAGWERK_NODE_NAME")
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok().map(|s| s.trim().to_string()))
        .or_else(|| std::env::var("HOSTNAME").ok())
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "tagwerk-node".into())
}

// ------------------------------------------------------------------------------------------------
// Outgoing messages: sent over the current connection, dropped while disconnected.

#[derive(Default)]
pub struct Outbox {
    tx: Mutex<Option<mpsc::UnboundedSender<WsMessage>>>,
    seq: AtomicU64,
    /// message id of a sent terminal result → attempt id (deleted on `ack`)
    pending_acks: Mutex<HashMap<String, String>>,
    disconnect: Notify,
}

impl Outbox {
    fn next_id(&self) -> String {
        format!("n{}", self.seq.fetch_add(1, Ordering::Relaxed) + 1)
    }
    pub fn send(&self, msg: Message) -> Option<String> {
        self.send_re(msg, None)
    }
    pub fn send_re(&self, msg: Message, re: Option<&str>) -> Option<String> {
        let id = self.next_id();
        let text = proto::encode(&id, re, &msg);
        let guard = self.tx.lock().unwrap();
        let tx = guard.as_ref()?;
        tx.send(WsMessage::Text(text.into())).ok()?;
        Some(id)
    }
    fn set(&self, tx: Option<mpsc::UnboundedSender<WsMessage>>) {
        *self.tx.lock().unwrap() = tx;
    }
}

// ------------------------------------------------------------------------------------------------
// Printer workers

enum Cmd {
    /// `raw` is set for raw jobs (bytes sent unchanged, spec 8); `pages` is empty then
    Print { offer: JobOffer, pages: Vec<MonoBitmap>, raw: Option<Vec<u8>> },
    Describe(oneshot::Sender<(Capabilities, proto::JsonMap, Vec<proto::ActionDescriptor>)>),
    ReadSettings { re: String },
    ApplySettings(proto::SettingsApply),
    Action { re: String, run: proto::ActionRun },
    StatusNow,
}

struct PrinterHandle {
    tx: mpsc::Sender<Cmd>,
    busy: Arc<AtomicBool>,
    caps: Arc<Mutex<Capabilities>>,
    attached: AttachedPrinter,
}

struct JobSink {
    out: Arc<Outbox>,
    inflight: Arc<InflightStore>,
    report: Mutex<InflightReport>,
}

impl ProgressSink for JobSink {
    fn progress(&self, labels_done: u32, bytes_sent: u64, confirmation: Confirmation) {
        let r = {
            let mut r = self.report.lock().unwrap();
            r.labels_done = labels_done;
            r.bytes_sent = bytes_sent;
            r.confirmation = Some(confirmation);
            r.clone()
        };
        if let Err(e) = self.inflight.write_throttled(&r) {
            warn!(error = %e, "inflight marker update failed");
        }
        self.out.send(Message::JobProgress(JobProgress { job_id: r.job_id, attempt_id: r.attempt_id, labels_done, confirmation }));
    }
    fn disconnect_hub(&self) {
        info!("virtual driver requested hub disconnect (disconnect_midway)");
        self.out.disconnect.notify_one();
    }
}

struct Worker {
    printer_id: String,
    device: Box<dyn Device>,
    out: Arc<Outbox>,
    inflight: Arc<InflightStore>,
    busy: Arc<AtomicBool>,
    caps: Arc<Mutex<Capabilities>>,
    overrides: Option<proto::CapabilityOverrides>,
    status_every: Duration,
    last_status: Option<proto::PrinterStatus>,
}

impl Worker {
    async fn run(mut self, mut rx: mpsc::Receiver<Cmd>) {
        // identification may take seconds (network printers) – done here, not in attach, so the hub session never blocks
        if let Err(e) = self.device.identify().await {
            debug!(printer = %self.printer_id, error = %e, "identify failed");
        }
        // always once: manually added printers only get their real schema/capabilities from here
        self.sync_caps(true);
        let mut tick = tokio::time::interval(self.status_every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                cmd = rx.recv() => {
                    let Some(cmd) = cmd else { break };
                    self.handle(cmd).await;
                }
                _ = tick.tick() => self.report_status(true).await,
            }
        }
        debug!(printer = %self.printer_id, "worker stopped");
    }

    fn effective_caps(&self) -> Capabilities {
        let c = self.device.capabilities();
        match &self.overrides {
            Some(o) => c.with_overrides(o),
            None => c,
        }
    }

    /// Sends printer.capabilities when the effective capabilities changed (identification, settings).
    /// The hub gets the detected capabilities (it merges the admin overrides itself and shows both, D-133);
    /// the node keeps the effective ones for its own checks.
    fn sync_caps(&mut self, force: bool) {
        let caps = self.effective_caps();
        let changed = { *self.caps.lock().unwrap() != caps };
        if changed || force {
            *self.caps.lock().unwrap() = caps;
            self.out.send(Message::PrinterCapabilities(PrinterCapabilitiesMsg {
                printer_id: self.printer_id.clone(),
                capabilities: self.device.capabilities(),
                settings_schema: self.device.settings_schema(),
                actions: self.device.actions(),
            }));
        }
    }

    async fn report_status(&mut self, force: bool) {
        let st = match self.device.status().await {
            Ok(s) => s,
            Err(e) => proto::PrinterStatus {
                state: proto::PrinterState::Offline,
                conditions: vec![proto::Condition { code: proto::ConditionCode::CommunicationError, severity: proto::Severity::Error, message: Some(e.to_string()) }],
                battery_percent: None,
                odometer: None,
                firmware: None,
            },
        };
        self.sync_caps(false);
        let st = if self.busy.load(Ordering::SeqCst) && st.state == proto::PrinterState::Ready { proto::PrinterStatus { state: proto::PrinterState::Printing, ..st } } else { st };
        if force || self.last_status.as_ref() != Some(&st) {
            self.out.send(Message::PrinterStatus(PrinterStatusMsg { printer_id: self.printer_id.clone(), status: st.clone(), at: now_iso() }));
            self.last_status = Some(st);
        }
    }

    async fn handle(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Print { offer, pages, raw } => {
                self.print(offer, pages, raw).await;
                self.busy.store(false, Ordering::SeqCst);
                self.report_status(false).await;
            }
            Cmd::Describe(reply) => {
                let _ = reply.send((self.device.capabilities(), self.device.settings_schema(), self.device.actions()));
            }
            Cmd::StatusNow => self.report_status(true).await,
            Cmd::ReadSettings { re } => match self.device.read_settings().await {
                Ok(s) => {
                    self.out.send_re(Message::SettingsValues(SettingsValues { printer_id: self.printer_id.clone(), values: s.values, at: now_iso(), raw: s.raw }), Some(&re));
                }
                Err(e) => {
                    self.out.send_re(Message::Error(ErrorPayload { code: e.code().into(), message: e.to_string() }), Some(&re));
                }
            },
            Cmd::ApplySettings(a) => {
                let msg = match self.device.apply_settings(&a.values, a.persist).await {
                    Ok(o) => SettingsApplied { change_id: a.change_id, state: o.state, readback: o.readback, persisted: o.persisted, mismatches: (!o.mismatches.is_empty()).then_some(o.mismatches), error: o.error },
                    Err(e) => SettingsApplied {
                        change_id: a.change_id,
                        state: proto::ApplyState::Failed,
                        readback: Default::default(),
                        persisted: if a.persist { proto::Persisted::Failed } else { proto::Persisted::NotRequested },
                        mismatches: None,
                        error: Some(e.to_string()),
                    },
                };
                self.out.send(Message::SettingsApplied(msg));
                // capabilities may depend on settings (virtual: dpi, printWidthDots)
                self.sync_caps(false);
                self.report_status(false).await;
            }
            Cmd::Action { re, run } => {
                let params = run.params.clone().unwrap_or_default();
                let res = match self.device.run_action(&run.action, &params).await {
                    Ok(o) => ActionResult { action_id: run.action_id, ok: o.ok, message: o.message, data: o.data },
                    Err(e) => ActionResult { action_id: run.action_id, ok: false, message: Some(e.to_string()), data: None },
                };
                self.out.send_re(Message::ActionResult(res), Some(&re));
            }
        }
    }

    async fn print(&mut self, offer: JobOffer, pages: Vec<MonoBitmap>, raw: Option<Vec<u8>>) {
        let job = JobRef { job_id: offer.job_id.clone(), attempt_id: offer.attempt_id.clone() };
        // printer must be reachable before we start; otherwise the offer is rejected (hub: dispatched → ready)
        match self.device.status().await {
            Ok(s) if s.state == proto::PrinterState::Offline || s.conditions.iter().any(|c| c.severity == proto::Severity::Error) => {
                // an error condition (paper out, head open, paused …) lets the job wait in the hub (spec 8.3)
                let why = s.conditions.iter().find(|c| c.severity == proto::Severity::Error).and_then(|c| c.message.clone()).unwrap_or_else(|| "Drucker offline".into());
                // rejection first: the hub marks the printer offline on printer_offline (D-112) until the next status,
                // which follows immediately and carries the actual condition
                self.out.send(Message::JobRejected(JobRejected { job_id: job.job_id, attempt_id: job.attempt_id, code: RejectCode::PrinterOffline, message: why }));
                self.report_status(true).await;
                return;
            }
            Err(e) => {
                self.out.send(Message::JobRejected(JobRejected { job_id: job.job_id, attempt_id: job.attempt_id, code: RejectCode::PrinterOffline, message: e.to_string() }));
                return;
            }
            _ => {}
        }
        let report = InflightReport {
            job_id: offer.job_id.clone(),
            attempt_id: offer.attempt_id.clone(),
            printer_id: self.printer_id.clone(),
            state: InflightState::Started,
            labels_done: 0,
            bytes_sent: 0,
            safe: None,
            confirmation: None,
            code: None,
            message: None,
        };
        // marker first (fsync), then job.started, then the first byte (spec 7.5)
        if let Err(e) = self.inflight.write(&report) {
            warn!(error = %e, "cannot write inflight marker – rejecting job");
            self.out.send(Message::JobRejected(JobRejected { job_id: job.job_id, attempt_id: job.attempt_id, code: RejectCode::Unsupported, message: format!("inflight marker: {e}") }));
            return;
        }
        self.out.send(Message::JobStarted(job.clone()));
        let payload = PrintPayload {
            kind: match raw {
                Some(bytes) => PrintKind::Raw { bytes },
                None => PrintKind::Raster { dpi: offer.dpi, pages, sequence: offer.sequence.iter().map(|&i| i as usize).collect() },
            },
            job_settings: offer.job_settings.clone(),
        };
        let sink = JobSink { out: self.out.clone(), inflight: self.inflight.clone(), report: Mutex::new(report) };
        let result = self.device.print(&payload, &sink).await;
        let mut r = sink.report.lock().unwrap().clone();
        let msg = match result {
            Ok(o) => {
                r.state = InflightState::Completed;
                r.labels_done = o.labels_done;
                r.bytes_sent = o.bytes_sent;
                r.confirmation = Some(o.confirmation);
                Message::JobCompleted(JobCompleted { job_id: r.job_id.clone(), attempt_id: r.attempt_id.clone(), labels_done: o.labels_done, bytes_sent: o.bytes_sent, confirmation: o.confirmation })
            }
            Err(e) => {
                r.state = InflightState::Failed;
                r.labels_done = e.labels_done;
                r.bytes_sent = e.bytes_sent;
                r.safe = Some(e.safe);
                r.code = Some(e.code.clone());
                r.message = Some(e.message.clone());
                Message::JobFailed(JobFailed { job_id: r.job_id.clone(), attempt_id: r.attempt_id.clone(), labels_done: e.labels_done, bytes_sent: e.bytes_sent, safe: e.safe, code: e.code, message: e.message })
            }
        };
        if let Err(e) = self.inflight.write(&r) {
            warn!(error = %e, "inflight marker (terminal) write failed");
        }
        info!(job = %r.job_id, state = ?r.state, labels = r.labels_done, "job finished");
        // repeated in every hello until acknowledged
        if let Some(id) = self.out.send(msg) {
            self.out.pending_acks.lock().unwrap().insert(id, r.attempt_id.clone());
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Node

struct PendingOffer {
    offer: JobOffer,
    pages: HashMap<String, MonoBitmap>,
}

pub struct Node {
    cfg: RunConfig,
    drivers: Vec<Arc<dyn Driver>>,
    out: Arc<Outbox>,
    inflight: Arc<InflightStore>,
    printers: HashMap<String, PrinterHandle>,
    pending: HashMap<String, PendingOffer>,
    status_every: Duration,
    /// local ids of wired devices (USB/serial/TCP/…, not BLE) seen at the last scan – for `printer.gone` (spec 7.5)
    present: HashSet<String>,
}

/// Wired devices are rescanned this often; additions are announced, removals reported as `printer.gone`.
const RESCAN_EVERY: Duration = Duration::from_secs(5);

impl Node {
    pub fn new(cfg: RunConfig, drivers: Vec<Box<dyn Driver>>) -> Result<Node> {
        let inflight = Arc::new(InflightStore::open(&cfg.data_dir)?);
        let n = inflight.recover_after_start();
        if n > 0 {
            warn!(count = n, "found jobs interrupted by a restart – reporting them as unknown");
        }
        Ok(Node {
            cfg,
            drivers: drivers.into_iter().map(Arc::from).collect(),
            out: Arc::new(Outbox::default()),
            inflight,
            printers: HashMap::new(),
            pending: HashMap::new(),
            status_every: Duration::from_secs(30),
            present: HashSet::new(),
        })
    }

    fn driver(&self, name: &str) -> Option<Arc<dyn Driver>> {
        self.drivers.iter().find(|d| d.name() == name).cloned()
    }

    pub async fn discover(&self) -> Vec<Discovered> {
        let mut all = vec![];
        for d in &self.drivers {
            all.extend(d.discover(&self.cfg.discovery).await);
        }
        for f in &self.cfg.fixed {
            if !all.iter().any(|x| x.local_id == f.local_id) {
                all.push(f.clone());
            }
        }
        all
    }

    /// Runs forever: connect, serve, reconnect with exponential backoff 1 s → 30 s ±20 % (spec 7.3).
    pub async fn run(mut self, shutdown: Arc<Notify>) -> Result<()> {
        let mut backoff = Duration::from_secs(1);
        loop {
            let started = std::time::Instant::now();
            tokio::select! {
                r = self.session() => match r {
                    Ok(()) => info!("hub connection closed"),
                    Err(e) => warn!(error = %e, "hub connection failed"),
                },
                _ = shutdown.notified() => {
                    info!("shutdown");
                    return Ok(());
                }
            }
            self.out.set(None);
            self.pending.clear();
            if started.elapsed() > Duration::from_secs(60) {
                backoff = Duration::from_secs(1);
            }
            let jitter = (SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().subsec_nanos() % 400) as f64 / 1000.0 - 0.2;
            let wait = backoff.mul_f64(1.0 + jitter);
            debug!(?wait, "reconnecting");
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = shutdown.notified() => return Ok(()),
            }
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    }

    async fn session(&mut self) -> Result<()> {
        let mut req = self.cfg.ws_url.as_str().into_client_request()?;
        req.headers_mut().insert("Authorization", HeaderValue::from_str(&format!("Bearer {}", self.cfg.credential))?);
        req.headers_mut().insert("Sec-WebSocket-Protocol", HeaderValue::from_static(proto::SUBPROTOCOL));
        let mut wsc = WebSocketConfig::default();
        wsc.max_message_size = Some(proto::MAX_MESSAGE_BYTES);
        wsc.max_frame_size = Some(proto::MAX_MESSAGE_BYTES);
        let connector = match self.cfg.pin {
            Some(pin) => Some(tokio_tungstenite::Connector::Rustls(crate::tls::pinned_config(pin)?)),
            None => None,
        };
        let (ws, resp) = tokio::time::timeout(Duration::from_secs(15), tokio_tungstenite::connect_async_tls_with_config(req, Some(wsc), false, connector)).await??;
        debug!(status = %resp.status(), "connected");
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<WsMessage>();
        self.out.set(Some(tx));

        // hello with all unacknowledged results + running jobs
        let reported: Vec<InflightReport> = self.inflight.all();
        let terminal: HashSet<String> = reported.iter().filter(|r| r.state != InflightState::Started).map(|r| r.attempt_id.clone()).collect();
        let hello_id = self
            .out
            .send(Message::Hello(Hello {
                protocol: proto::PROTOCOL_VERSION,
                node_version: NODE_VERSION.into(),
                platform: Platform { os: std::env::consts::OS.into(), arch: std::env::consts::ARCH.into(), hostname: hostname() },
                drivers: self.drivers.iter().map(|d| DriverInfo { name: d.name().into(), version: d.version().into() }).collect(),
                inflight: reported,
            }))
            .ok_or_else(|| anyhow!("connection closed"))?;

        let out = self.out.clone();
        let writer = tokio::spawn(async move {
            let mut ping = tokio::time::interval(Duration::from_secs(15));
            ping.tick().await;
            loop {
                tokio::select! {
                    m = rx.recv() => match m {
                        Some(m) => if sink.send(m).await.is_err() { break },
                        None => break,
                    },
                    _ = ping.tick() => if sink.send(WsMessage::Ping(Vec::new().into())).await.is_err() { break },
                    _ = out.disconnect.notified() => {
                        let _ = sink.send(WsMessage::Close(None)).await;
                        break;
                    }
                }
            }
            let _ = sink.close().await;
        });

        let mut last_seen = std::time::Instant::now();
        let mut watchdog = tokio::time::interval(Duration::from_secs(5));
        let mut rescan = tokio::time::interval(RESCAN_EVERY);
        rescan.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        rescan.tick().await;
        let result: Result<()> = loop {
            tokio::select! {
                _ = rescan.tick() => self.rescan().await,
                frame = stream.next() => {
                    let Some(frame) = frame else { break Ok(()) };
                    let frame = match frame { Ok(f) => f, Err(e) => break Err(e.into()) };
                    last_seen = std::time::Instant::now();
                    match frame {
                        WsMessage::Text(t) => {
                            if let Err(e) = self.on_text(t.as_str(), &hello_id, &terminal).await {
                                warn!(error = %e, "message handling failed");
                            }
                        }
                        WsMessage::Binary(b) => self.on_binary(&b),
                        WsMessage::Close(c) => {
                            info!(close = ?c, "hub closed the connection");
                            break Ok(());
                        }
                        _ => {}
                    }
                }
                _ = watchdog.tick() => {
                    if last_seen.elapsed() > Duration::from_secs(45) { break Err(anyhow!("no traffic for 45 s")); }
                    if writer.is_finished() { break Ok(()); }
                }
            }
        };
        self.out.set(None);
        writer.abort();
        result
    }

    async fn on_text(&mut self, text: &str, hello_id: &str, terminal: &HashSet<String>) -> Result<()> {
        let env = match proto::parse(text) {
            Ok(e) => e,
            Err(e) => {
                warn!(error = %e, "invalid message from hub");
                if matches!(e, proto::ParseError::UnknownType { .. } | proto::ParseError::InvalidPayload { .. }) {
                    self.out.send_re(Message::Error(ErrorPayload { code: e.code().into(), message: e.to_string() }), e.id());
                }
                return Ok(());
            }
        };
        match env.msg {
            Message::Welcome(w) => {
                if env.re.as_deref() == Some(hello_id) {
                    // D-104: welcome acknowledges all terminal results reported in hello
                    for a in terminal {
                        self.inflight.remove(a);
                    }
                }
                info!(node_id = %w.node_id, hub = %w.hub_version, printers = w.printers.len(), "welcome");
                self.status_every = Duration::from_secs(w.status_interval_sec.clamp(5, 3600) as u64);
                for p in w.printers {
                    self.attach(p).await;
                }
                self.announce().await;
                for h in self.printers.values() {
                    let _ = h.tx.send(Cmd::StatusNow).await;
                }
            }
            Message::Ack(_) => {
                if let Some(re) = env.re {
                    if let Some(attempt) = self.out.pending_acks.lock().unwrap().remove(&re) {
                        self.inflight.remove(&attempt);
                    }
                }
            }
            Message::Discover(_) => self.announce().await,
            Message::PrinterAttach(p) => {
                self.attach(p).await;
                self.announce().await;
            }
            Message::PrinterDetach(p) => {
                if let Some(h) = self.printers.get(&p.printer_id) {
                    if !h.busy.load(Ordering::SeqCst) {
                        self.printers.remove(&p.printer_id);
                    }
                }
            }
            Message::JobOffer(offer) => self.on_offer(offer),
            Message::JobCancel(j) => {
                // only an offer whose pages are still arriving has certainly not started
                if self.pending.remove(&j.attempt_id).is_some() {
                    self.out.send(Message::JobCanceled(j));
                } else {
                    self.out.send(Message::JobCancelRejected(j));
                }
            }
            Message::SettingsRead(p) => match self.printers.get(&p.printer_id) {
                Some(h) => {
                    if h.busy.load(Ordering::SeqCst) {
                        self.out.send_re(Message::Error(ErrorPayload { code: "busy".into(), message: "Drucker druckt gerade".into() }), Some(&env.id));
                    } else {
                        let _ = h.tx.send(Cmd::ReadSettings { re: env.id }).await;
                    }
                }
                None => {
                    self.out.send_re(Message::Error(ErrorPayload { code: "not_attached".into(), message: "Drucker nicht zugeordnet".into() }), Some(&env.id));
                }
            },
            Message::SettingsApply(a) => match self.printers.get(&a.printer_id) {
                Some(h) if !h.busy.load(Ordering::SeqCst) => {
                    let _ = h.tx.send(Cmd::ApplySettings(a)).await;
                }
                Some(_) => {
                    self.out.send(Message::SettingsApplied(SettingsApplied { change_id: a.change_id, state: proto::ApplyState::Failed, readback: Default::default(), persisted: proto::Persisted::NotRequested, mismatches: None, error: Some("busy".into()) }));
                }
                None => {
                    self.out.send(Message::SettingsApplied(SettingsApplied { change_id: a.change_id, state: proto::ApplyState::Failed, readback: Default::default(), persisted: proto::Persisted::NotRequested, mismatches: None, error: Some("not_attached".into()) }));
                }
            },
            Message::ActionRun(run) => match self.printers.get(&run.printer_id) {
                Some(h) if !h.busy.load(Ordering::SeqCst) => {
                    let _ = h.tx.send(Cmd::Action { re: env.id, run }).await;
                }
                Some(_) => {
                    self.out.send_re(Message::Error(ErrorPayload { code: "busy".into(), message: "Drucker druckt gerade".into() }), Some(&env.id));
                }
                None => {
                    self.out.send_re(Message::ActionResult(ActionResult { action_id: run.action_id, ok: false, message: Some("Drucker nicht zugeordnet".into()), data: None }), Some(&env.id));
                }
            },
            Message::Error(e) => warn!(code = %e.code, message = %e.message, re = ?env.re, "hub reported error"),
            other => {
                self.out.send_re(Message::Error(ErrorPayload { code: "unexpected_type".into(), message: format!("{} wird vom Node nicht erwartet", other.type_name()) }), Some(&env.id));
            }
        }
        Ok(())
    }

    fn on_offer(&mut self, offer: JobOffer) {
        let reject = |code: RejectCode, msg: &str| Message::JobRejected(JobRejected { job_id: offer.job_id.clone(), attempt_id: offer.attempt_id.clone(), code, message: msg.into() });
        let Some(h) = self.printers.get(&offer.printer_id) else {
            self.out.send(reject(RejectCode::NotAttached, "Drucker an diesem Node nicht zugeordnet"));
            return;
        };
        if h.busy.load(Ordering::SeqCst) || self.pending.values().any(|p| p.offer.printer_id == offer.printer_id) {
            self.out.send(reject(RejectCode::Busy, "Drucker druckt bereits"));
            return;
        }
        if offer.kind == proto::JobKind::Raw {
            // the driver decides whether it takes raw bytes (Zebra, virtual); exactly one identity payload follows
            if offer.pages.len() != 1 {
                self.out.send(reject(RejectCode::InvalidPayload, "Raw-Job braucht genau einen Datenblock"));
                return;
            }
            self.pending.insert(offer.attempt_id.clone(), PendingOffer { offer, pages: HashMap::new() });
            return;
        }
        let caps = h.caps.lock().unwrap().clone();
        if offer.dpi != caps.dpi {
            self.out.send(reject(RejectCode::InvalidPayload, &format!("Auflösung {} dpi passt nicht zum Drucker ({} dpi)", offer.dpi, caps.dpi)));
            return;
        }
        if let Some(p) = offer.pages.iter().find(|p| p.width_dots > caps.print_width_dots) {
            self.out.send(reject(RejectCode::InvalidPayload, &format!("Seite {} Dots breit, Druckkopf {} Dots", p.width_dots, caps.print_width_dots)));
            return;
        }
        if offer.sequence.iter().any(|&i| i as usize >= offer.pages.len()) || offer.pages.is_empty() {
            self.out.send(reject(RejectCode::InvalidPayload, "sequence verweist auf unbekannte Seite"));
            return;
        }
        self.pending.insert(offer.attempt_id.clone(), PendingOffer { offer, pages: HashMap::new() });
    }

    fn on_binary(&mut self, frame: &[u8]) {
        let (header, payload) = match proto::decode_binary(frame) {
            Ok(x) => x,
            Err(e) => {
                warn!(error = %e, "invalid binary frame");
                return;
            }
        };
        let Some(p) = self.pending.get_mut(&header.attempt_id) else {
            debug!(attempt = %header.attempt_id, "binary frame for unknown offer");
            return;
        };
        let reject = |p: &PendingOffer, msg: String| Message::JobRejected(JobRejected { job_id: p.offer.job_id.clone(), attempt_id: p.offer.attempt_id.clone(), code: RejectCode::InvalidPayload, message: msg });
        let hash = header.hash.clone().unwrap_or_default();
        if p.offer.kind == proto::JobKind::Raw {
            let p = self.pending.remove(&header.attempt_id).unwrap();
            let ok = header.t == "job.raw" && header.encoding == "identity" && p.offer.pages[0].hash == hash && hex_sha256(payload) == hash;
            if !ok {
                self.out.send(reject(&p, "Raw-Daten passen nicht zum Angebot (Typ, Kodierung oder Prüfsumme)".into()));
                return;
            }
            let Some(h) = self.printers.get(&p.offer.printer_id) else { return };
            h.busy.store(true, Ordering::SeqCst);
            self.out.send(Message::JobAccepted(JobRef { job_id: p.offer.job_id.clone(), attempt_id: p.offer.attempt_id.clone() }));
            if h.tx.try_send(Cmd::Print { offer: p.offer.clone(), pages: vec![], raw: Some(payload.to_vec()) }).is_err() {
                h.busy.store(false, Ordering::SeqCst);
                self.out.send(Message::JobRejected(JobRejected { job_id: p.offer.job_id, attempt_id: p.offer.attempt_id, code: RejectCode::Busy, message: "Worker ausgelastet".into() }));
            }
            return;
        }
        let Some(meta) = p.offer.pages.iter().find(|x| x.hash == hash) else {
            let m = reject(p, format!("unbekannte Seite {hash}"));
            self.pending.remove(&header.attempt_id);
            self.out.send(m);
            return;
        };
        let data = if header.encoding == "deflate-raw" {
            let mut d = flate2::read::DeflateDecoder::new(payload).take(proto::MAX_MESSAGE_BYTES as u64 * 4);
            let mut v = vec![];
            if let Err(e) = d.read_to_end(&mut v) {
                let m = reject(p, format!("Dekompression fehlgeschlagen: {e}"));
                self.pending.remove(&header.attempt_id);
                self.out.send(m);
                return;
            }
            v
        } else {
            payload.to_vec()
        };
        match MonoBitmap::from_data(meta.width_dots, meta.height_dots, p.offer.dpi, data) {
            Ok(b) => {
                p.pages.insert(hash, b);
            }
            Err(e) => {
                let m = reject(p, e);
                self.pending.remove(&header.attempt_id);
                self.out.send(m);
                return;
            }
        }
        if p.pages.len() == p.offer.pages.len() {
            let mut p = self.pending.remove(&header.attempt_id).unwrap();
            let pages: Vec<MonoBitmap> = p.offer.pages.iter().map(|m| p.pages.remove(&m.hash).unwrap()).collect();
            let Some(h) = self.printers.get(&p.offer.printer_id) else { return };
            h.busy.store(true, Ordering::SeqCst);
            self.out.send(Message::JobAccepted(JobRef { job_id: p.offer.job_id.clone(), attempt_id: p.offer.attempt_id.clone() }));
            if h.tx.try_send(Cmd::Print { offer: p.offer.clone(), pages, raw: None }).is_err() {
                h.busy.store(false, Ordering::SeqCst);
                self.out.send(Message::JobRejected(JobRejected { job_id: p.offer.job_id, attempt_id: p.offer.attempt_id, code: RejectCode::Busy, message: "Worker ausgelastet".into() }));
            }
        }
    }

    async fn attach(&mut self, a: AttachedPrinter) {
        if let Some(h) = self.printers.get(&a.printer_id) {
            if h.attached == a {
                return;
            }
            if h.busy.load(Ordering::SeqCst) {
                warn!(printer = %a.printer_id, "attach change ignored while printing");
                return;
            }
        }
        let Some(driver) = self.driver(&a.driver) else {
            warn!(driver = %a.driver, "driver not available on this node");
            return;
        };
        let mut device = match driver.open(&a.connection).await {
            Ok(d) => d,
            Err(e) => {
                warn!(printer = %a.printer_id, error = %e, "cannot open device");
                return;
            }
        };
        device.set_capability_overrides(a.capability_overrides.as_ref());
        let mut caps = device.capabilities();
        if let Some(o) = &a.capability_overrides {
            caps = caps.with_overrides(o);
        }
        let (tx, rx) = mpsc::channel(8);
        let busy = Arc::new(AtomicBool::new(false));
        let caps = Arc::new(Mutex::new(caps));
        let every = a.desired_status_interval_sec.map(|s| Duration::from_secs(s.clamp(5, 3600) as u64)).unwrap_or(self.status_every);
        let worker = Worker {
            printer_id: a.printer_id.clone(),
            device,
            out: self.out.clone(),
            inflight: self.inflight.clone(),
            busy: busy.clone(),
            caps: caps.clone(),
            overrides: a.capability_overrides.clone(),
            status_every: every,
            last_status: None,
        };
        tokio::spawn(worker.run(rx));
        info!(printer = %a.printer_id, driver = %a.driver, "printer attached");
        self.printers.insert(a.printer_id.clone(), PrinterHandle { tx, busy, caps, attached: a });
    }

    /// Cheap scan of wired devices (no BLE scan: a connected BLE printer does not advertise).
    async fn rescan(&mut self) {
        let cfg = DiscoveryConfig { ble: false, ..self.cfg.discovery.clone() };
        let mut now = HashSet::new();
        for d in &self.drivers {
            for x in d.discover(&cfg).await {
                now.insert(x.local_id);
            }
        }
        for f in &self.cfg.fixed {
            now.insert(f.local_id.clone());
        }
        let gone: Vec<String> = self.present.difference(&now).cloned().collect();
        for local_id in gone {
            info!(device = %local_id, "device gone");
            self.present.remove(&local_id);
            self.out.send(Message::PrinterGone(proto::LocalIdRef { local_id }));
        }
        if now.iter().any(|id| !self.present.contains(id)) {
            self.announce().await;
        }
    }

    /// printer.discovered for every device (also attached ones, after each start – spec 7.5).
    async fn announce(&mut self) {
        let found = self.discover().await;
        self.present = found.iter().filter(|d| !matches!(d.connection, proto::Connection::Ble { .. })).map(|d| d.local_id.clone()).collect();
        for d in found {
            let attached = self.printers.values().find(|h| h.attached.local_id.as_deref() == Some(&d.local_id) || h.attached.connection == d.connection);
            let desc = match attached {
                Some(h) => {
                    let (tx, rx) = oneshot::channel();
                    if h.tx.send(Cmd::Describe(tx)).await.is_err() {
                        continue;
                    }
                    match rx.await {
                        Ok(x) => x,
                        Err(_) => continue,
                    }
                }
                None => {
                    let Some(driver) = self.driver(&d.driver) else { continue };
                    match driver.open(&d.connection).await {
                        Ok(dev) => (dev.capabilities(), dev.settings_schema(), dev.actions()),
                        Err(e) => {
                            warn!(device = %d.local_id, error = %e, "cannot open discovered device");
                            continue;
                        }
                    }
                }
            };
            self.out.send(Message::PrinterDiscovered(PrinterDiscovered {
                local_id: d.local_id,
                driver: d.driver,
                model: d.model,
                serial: d.serial,
                connection: d.connection,
                capabilities: desc.0,
                settings_schema: desc.1,
                actions: desc.2,
            }));
        }
    }
}

/// JSON summary of a device for `discover`/`status` CLI output.
pub fn describe_json(d: &Discovered, caps: &Capabilities, status: Option<&proto::PrinterStatus>) -> serde_json::Value {
    json!({ "localId": d.local_id, "driver": d.driver, "model": d.model, "serial": d.serial, "connection": d.connection, "capabilities": caps, "status": status })
}

fn hex_sha256(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}
