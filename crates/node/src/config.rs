//! node.toml + credentials.toml (spec 7.6).
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tagwerk_protocol::Connection;

pub const DEFAULT_CONFIG: &str = "/etc/tagwerk-node/node.toml";
pub const DEFAULT_DATA_DIR: &str = "/var/lib/tagwerk-node";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct NodeConfig {
    pub data_dir: PathBuf,
    pub log_level: String,
    pub allow_insecure: bool,
    pub discovery: Discovery,
    #[serde(rename = "device")]
    pub devices: Vec<FixedDevice>,
}

impl Default for NodeConfig {
    fn default() -> Self {
        NodeConfig { data_dir: PathBuf::from(DEFAULT_DATA_DIR), log_level: "info".into(), allow_insecure: false, discovery: Discovery::default(), devices: vec![] }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct Discovery {
    pub usb: bool,
    pub serial: bool,
    pub ble: bool,
}

impl Default for Discovery {
    fn default() -> Self {
        Discovery { usb: true, serial: false, ble: false }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FixedDevice {
    pub driver: String,
    pub connection: Connection,
}

impl NodeConfig {
    pub fn load(path: &Path) -> Result<NodeConfig> {
        if !path.exists() {
            return Ok(NodeConfig::default());
        }
        let text = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let cfg: NodeConfig = toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<()> {
        if !["error", "warn", "info", "debug", "trace"].contains(&self.log_level.as_str()) {
            bail!("log_level must be one of error|warn|info|debug|trace");
        }
        for d in &self.devices {
            if !["virtual", "zebra-zpl"].contains(&d.driver.as_str()) {
                bail!("driver {} is not compiled into this node (available: virtual, zebra-zpl)", d.driver);
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Credentials {
    pub hub_url: String,
    pub node_id: String,
    pub credential: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

impl Credentials {
    pub fn path(data_dir: &Path) -> PathBuf {
        data_dir.join("credentials.toml")
    }
    pub fn load(data_dir: &Path) -> Result<Credentials> {
        let p = Self::path(data_dir);
        let text = std::fs::read_to_string(&p).with_context(|| format!("{} fehlt – zuerst `tagwerk-node pair` ausführen", p.display()))?;
        Ok(toml::from_str(&text)?)
    }
    pub fn save(&self, data_dir: &Path) -> Result<()> {
        std::fs::create_dir_all(data_dir)?;
        let p = Self::path(data_dir);
        let tmp = p.with_extension("toml.tmp");
        std::fs::write(&tmp, toml::to_string(self)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &p)?;
        Ok(())
    }
}

/// http(s)://host[:port][/] → ws(s)://host[:port]/node
pub fn ws_url(hub_url: &str) -> Result<String> {
    let u = hub_url.trim_end_matches('/');
    let ws = if let Some(rest) = u.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = u.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if u.starts_with("ws://") || u.starts_with("wss://") {
        u.to_string()
    } else {
        bail!("hub URL must start with http(s):// or ws(s)://");
    };
    Ok(if ws.ends_with("/node") { ws } else { format!("{ws}/node") })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_spec_example() {
        let cfg: NodeConfig = toml::from_str(
            r#"
data_dir = "/var/lib/tagwerk-node"
log_level = "info"
allow_insecure = false

[discovery]
usb = true
serial = false
ble = false

[[device]]
driver = "virtual"
connection = { kind = "virtual", name = "bench" }
"#,
        )
        .unwrap();
        assert_eq!(cfg.devices.len(), 1);
        assert_eq!(cfg.devices[0].connection, Connection::Virtual { name: "bench".into() });
        cfg.validate().unwrap();
    }

    #[test]
    fn ws_urls() {
        assert_eq!(ws_url("https://labels.example.lan").unwrap(), "wss://labels.example.lan/node");
        assert_eq!(ws_url("http://127.0.0.1:8080/").unwrap(), "ws://127.0.0.1:8080/node");
        assert_eq!(ws_url("ws://127.0.0.1:8080/node").unwrap(), "ws://127.0.0.1:8080/node");
        assert!(ws_url("ftp://x").is_err());
    }

    #[test]
    fn credentials_round_trip() {
        let d = tempfile::tempdir().unwrap();
        let c = Credentials { hub_url: "https://h".into(), node_id: "nod_1".into(), credential: "twn_x".into(), fingerprint: None };
        c.save(d.path()).unwrap();
        let c2 = Credentials::load(d.path()).unwrap();
        assert_eq!(c2.node_id, "nod_1");
    }
}
