//! tagwerk-node: hardware gateway without business logic (spec 07).

mod config;
mod inflight;
mod runtime;
mod tls;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use fs2::FileExt;
use serde_json::json;
use tagwerk_drivers::{Discovered, DiscoveryConfig, MonoBitmap, PrintKind, PrintPayload, ProgressSink};
use tagwerk_protocol::Confirmation;
use tokio::sync::Notify;
use tracing::info;

use config::{Credentials, NodeConfig};
use runtime::{hostname, Node, RunConfig, NODE_VERSION};

#[derive(Parser)]
#[command(name = "tagwerk-node", version = NODE_VERSION, about = "Tagwerk Node – Drucker-Gateway")]
struct Cli {
    /// path to node.toml
    #[arg(long, global = true, default_value = config::DEFAULT_CONFIG)]
    config: PathBuf,
    /// overrides data_dir from node.toml
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Pair with a hub using a one-time pairing token
    Pair {
        #[arg(long)]
        hub: String,
        #[arg(long)]
        token: String,
        #[arg(long)]
        fingerprint: Option<String>,
        #[arg(long)]
        name: Option<String>,
    },
    /// Service mode
    Run {
        /// sidecar mode inside the hub container (credential from TAGWERK_NODE_LOCAL_TOKEN)
        #[arg(long)]
        local: bool,
        /// hub WebSocket URL (local mode), e.g. ws://127.0.0.1:8080/node
        #[arg(long)]
        hub: Option<String>,
    },
    /// Print detected devices (without hub)
    Discover,
    /// Print local device status
    Status,
    /// Print a test pattern without hub
    TestPrint {
        #[arg(long)]
        device: String,
        #[arg(long, default_value = "grid")]
        pattern: String,
    },
    /// Validate configuration, change nothing
    Check,
}

fn init_logging(level: &str) {
    let filter = std::env::var("TAGWERK_NODE_LOG").unwrap_or_else(|_| level.to_string());
    let filter = tracing_subscriber::EnvFilter::try_new(format!("{filter},tungstenite=warn,tokio_tungstenite=warn")).unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(filter).with_target(false).init();
}

fn lock_data_dir(dir: &Path) -> Result<std::fs::File> {
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join("node.lock"))?;
    f.try_lock_exclusive().with_context(|| format!("another tagwerk-node is already running with data_dir {}", dir.display()))?;
    Ok(f)
}

fn discovery_config(cfg: &NodeConfig, local: bool) -> DiscoveryConfig {
    DiscoveryConfig {
        usb: cfg.discovery.usb,
        serial: cfg.discovery.serial,
        ble: cfg.discovery.ble,
        // the local sidecar always offers the test printer (spec 8.7)
        virtual_devices: if local { vec!["test".into()] } else { vec![] },
    }
}

fn fixed_devices(cfg: &NodeConfig) -> Vec<Discovered> {
    cfg.devices
        .iter()
        .map(|d| Discovered { local_id: d.connection.address(), driver: d.driver.clone(), model: d.driver.clone(), serial: None, connection: d.connection.clone() })
        .collect()
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let mut cfg = NodeConfig::load(&cli.config)?;
    if let Some(d) = &cli.data_dir {
        cfg.data_dir = d.clone();
    }
    init_logging(&cfg.log_level);

    match cli.cmd {
        Cmd::Pair { hub, token, fingerprint, name } => pair(&cfg, &hub, &token, fingerprint, name),
        Cmd::Run { local, hub } => run(cfg, local, hub).await,
        Cmd::Discover => {
            let drivers = tagwerk_drivers::registry(None);
            let dc = DiscoveryConfig { virtual_devices: vec!["test".into()], ..discovery_config(&cfg, true) };
            let mut out = vec![];
            for drv in &drivers {
                for d in drv.discover(&dc).await.into_iter().chain(fixed_devices(&cfg).into_iter().filter(|f| f.driver == drv.name())) {
                    if let Ok(dev) = drv.open(&d.connection).await {
                        out.push(runtime::describe_json(&d, &dev.capabilities(), None));
                    }
                }
            }
            println!("{}", serde_json::to_string_pretty(&out)?);
            Ok(())
        }
        Cmd::Status => {
            let drivers = tagwerk_drivers::registry(None);
            let dc = discovery_config(&cfg, true);
            let mut out = vec![];
            for drv in &drivers {
                for d in drv.discover(&dc).await.into_iter().chain(fixed_devices(&cfg).into_iter().filter(|f| f.driver == drv.name())) {
                    if let Ok(mut dev) = drv.open(&d.connection).await {
                        let st = dev.status().await.ok();
                        out.push(runtime::describe_json(&d, &dev.capabilities(), st.as_ref()));
                    }
                }
            }
            println!("{}", serde_json::to_string_pretty(&out)?);
            Ok(())
        }
        Cmd::TestPrint { device, pattern } => test_print(&cfg, &device, &pattern).await,
        Cmd::Check => {
            cfg.validate()?;
            let creds = Credentials::load(&cfg.data_dir);
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "config": cli.config, "dataDir": cfg.data_dir, "logLevel": cfg.log_level, "allowInsecure": cfg.allow_insecure,
                    "devices": cfg.devices.len(), "paired": creds.is_ok(), "hub": creds.ok().map(|c| c.hub_url),
                }))?
            );
            Ok(())
        }
    }
}

fn pair(cfg: &NodeConfig, hub: &str, token: &str, fingerprint: Option<String>, name: Option<String>) -> Result<()> {
    let pin = fingerprint.as_deref().map(tls::parse_fingerprint).transpose()?;
    let base = hub.trim_end_matches('/');
    if base.starts_with("http://") && !cfg.allow_insecure {
        bail!("refusing to pair over plain http – use https or set allow_insecure = true in node.toml");
    }
    if pin.is_some() && !base.starts_with("https://") {
        bail!("--fingerprint needs an https:// hub URL");
    }
    let url = format!("{base}/api/v1/nodes/pair");
    let name = name.unwrap_or_else(hostname);
    let agent = match pin {
        Some(p) => ureq::AgentBuilder::new().tls_config(tls::pinned_config(p)?).build(),
        None => ureq::agent(),
    };
    let resp = agent
        .post(&url)
        .send_json(json!({ "pairingToken": token, "name": name, "platform": format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH), "version": NODE_VERSION }));
    let body: serde_json::Value = match resp {
        Ok(r) => r.into_json()?,
        Err(ureq::Error::Status(code, r)) => bail!("pairing failed ({code}): {}", r.into_string().unwrap_or_default()),
        Err(e) => bail!("pairing failed: {e}"),
    };
    let creds = Credentials {
        hub_url: base.to_string(),
        node_id: body["nodeId"].as_str().context("nodeId missing")?.to_string(),
        credential: body["credential"].as_str().context("credential missing")?.to_string(),
        fingerprint: pin.map(|p| tls::format_fingerprint(&p)),
    };
    creds.save(&cfg.data_dir)?;
    hand_over_to_service_user(&cfg.data_dir);
    println!("Gekoppelt als {} ({}). Starten mit: sudo systemctl enable --now tagwerk-node", name, creds.node_id);
    Ok(())
}

/// `sudo tagwerk-node pair` runs as root; the service runs as `tagwerk` (spec 7.8) and must own its data.
#[cfg(unix)]
fn hand_over_to_service_user(dir: &Path) {
    // only as root (effective uid from /proc, no libc needed); user lookup in /etc/passwd
    let euid = std::fs::read_to_string("/proc/self/status").ok().and_then(|st| st.lines().find(|l| l.starts_with("Uid:")).and_then(|l| l.split_whitespace().nth(2)).map(str::to_string));
    if euid.as_deref() != Some("0") {
        return;
    }
    let Ok(passwd) = std::fs::read_to_string("/etc/passwd") else { return };
    let Some((uid, gid)) = passwd.lines().find_map(|l| {
        let f: Vec<&str> = l.split(':').collect();
        (f.first() == Some(&"tagwerk") && f.len() > 3).then(|| (f[2].parse::<u32>().ok(), f[3].parse::<u32>().ok()))
    }) else {
        return;
    };
    let (Some(uid), Some(gid)) = (uid, gid) else { return };
    for p in [dir.to_path_buf(), dir.join("credentials.toml")] {
        if let Err(e) = std::os::unix::fs::chown(&p, Some(uid), Some(gid)) {
            eprintln!("warning: cannot hand {} to user tagwerk: {e}", p.display());
        }
    }
}

#[cfg(not(unix))]
fn hand_over_to_service_user(_dir: &Path) {}

async fn run(cfg: NodeConfig, local: bool, hub: Option<String>) -> Result<()> {
    let _lock = lock_data_dir(&cfg.data_dir)?;
    let (ws_url, credential, pin) = if local {
        let token = std::env::var("TAGWERK_NODE_LOCAL_TOKEN").context("TAGWERK_NODE_LOCAL_TOKEN not set (local mode)")?;
        let url = hub.unwrap_or_else(|| "ws://127.0.0.1:8080/node".into());
        // hub with own TLS: the sidecar pins the hub's certificate (D-136)
        let pin = std::env::var("TAGWERK_NODE_LOCAL_PIN").ok().map(|p| tls::parse_fingerprint(&p)).transpose()?;
        (config::ws_url(&url)?, token, pin)
    } else {
        let c = Credentials::load(&cfg.data_dir)?;
        let pin = c.fingerprint.as_deref().map(tls::parse_fingerprint).transpose()?;
        (config::ws_url(hub.as_deref().unwrap_or(&c.hub_url))?, c.credential, pin)
    };
    if ws_url.starts_with("ws://") && !local && !cfg.allow_insecure {
        bail!("refusing unencrypted ws:// – set allow_insecure = true for LAN tests (spec 7.3)");
    }
    info!(version = NODE_VERSION, hub = %ws_url, local, "starting tagwerk-node");
    let drivers = tagwerk_drivers::registry(Some(cfg.data_dir.clone()));
    let node = Node::new(RunConfig { ws_url, credential, pin, data_dir: cfg.data_dir.clone(), discovery: discovery_config(&cfg, local), fixed: fixed_devices(&cfg) }, drivers)?;
    let shutdown = Arc::new(Notify::new());
    let s2 = shutdown.clone();
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signal");
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
        s2.notify_one();
    });
    node.run(shutdown).await
}

struct PrintLog;
impl ProgressSink for PrintLog {
    fn progress(&self, labels_done: u32, bytes_sent: u64, confirmation: Confirmation) {
        println!("label {labels_done} ({bytes_sent} bytes, {confirmation:?})");
    }
}

async fn test_print(cfg: &NodeConfig, local_id: &str, pattern: &str) -> Result<()> {
    let drivers = tagwerk_drivers::registry(Some(cfg.data_dir.clone()));
    let dc = DiscoveryConfig { virtual_devices: vec!["test".into()], ..discovery_config(cfg, true) };
    for drv in &drivers {
        for d in drv.discover(&dc).await.into_iter().chain(fixed_devices(cfg)) {
            if d.local_id != local_id || d.driver != drv.name() {
                continue;
            }
            let mut dev = drv.open(&d.connection).await?;
            let caps = dev.capabilities();
            let w = caps.print_width_dots.min(caps.dpi * 2); // ≤ 2 inch
            let h = caps.dpi; // 1 inch
            let mut bmp = MonoBitmap::new(w, h, caps.dpi);
            for y in 0..h {
                for x in 0..w {
                    let black = match pattern {
                        "text" => (x / 8 + y / 8) % 2 == 0 && y < h / 2,
                        _ => x % 40 < 2 || y % 40 < 2 || x < 3 || y < 3 || x >= w - 3 || y >= h - 3,
                    };
                    bmp.set(x, y, black);
                }
            }
            let payload = PrintPayload { kind: PrintKind::Raster { dpi: caps.dpi, pages: vec![bmp], sequence: vec![0] }, job_settings: Default::default() };
            let out = dev.print(&payload, &PrintLog).await.map_err(|e| anyhow::anyhow!(e))?;
            println!("ok: {} label(s), {} bytes", out.labels_done, out.bytes_sent);
            return Ok(());
        }
    }
    bail!("device {local_id} not found (see `tagwerk-node discover`)")
}
