//! BLE transport for the B1 (spec 8.6): BlueZ via D-Bus (`bluer`). Characteristic
//! `bef8d6c9-9c21-4c9e-b632-bd58c1009f9f` for write-without-response (chunks of the MTU, 10 ms apart) and notifications.
//! The link connects lazily on first use and stays connected while idle.
use std::collections::HashMap;
use std::io;
use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use bluer::gatt::remote::{Characteristic, CharacteristicWriteRequest};
use bluer::gatt::WriteOp;
use bluer::{Address, Session};
use futures_util::StreamExt;
use tagwerk_protocol::Connection;
use tokio::sync::mpsc;
use tracing::{debug, info};

use super::link::Link;
use crate::{Discovered, DriverError};

pub const CHAR_UUID: &str = "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f";
/// Advertised name: `B1-<serial>` (verified on a real B1, 2026-12-06).
pub const NAME_PREFIX: &str = "B1";
const SCAN: Duration = Duration::from_secs(4);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CHUNK_PAUSE: Duration = Duration::from_millis(10);

fn ioe(e: impl std::fmt::Display) -> io::Error {
    io::Error::other(e.to_string())
}

/// Serial number from the advertised name `B1-I605040132`.
pub fn serial_from_name(name: &str) -> Option<String> {
    name.strip_prefix("B1-").filter(|s| !s.is_empty()).map(str::to_string)
}

/// Short LE scan; returns every device whose name starts with `B1`.
pub async fn discover(_known: &HashMap<String, String>) -> Vec<Discovered> {
    match scan().await {
        Ok(v) => v,
        Err(e) => {
            debug!(error = %e, "BLE discovery unavailable");
            vec![]
        }
    }
}

async fn scan() -> bluer::Result<Vec<Discovered>> {
    let session = Session::new().await?;
    let adapter = session.default_adapter().await?;
    if !adapter.is_powered().await? {
        adapter.set_powered(true).await?;
    }
    {
        let events = adapter.discover_devices().await?;
        tokio::pin!(events);
        let _ = tokio::time::timeout(SCAN, async { while events.next().await.is_some() {} }).await;
    }
    let mut out = Vec::new();
    for addr in adapter.device_addresses().await? {
        let dev = adapter.device(addr)?;
        let Some(name) = dev.name().await? else { continue };
        if !name.starts_with(NAME_PREFIX) {
            continue;
        }
        let conn = Connection::Ble { address: addr.to_string() };
        out.push(Discovered { local_id: conn.address(), driver: super::NAME.into(), model: "NIIMBOT B1".into(), serial: serial_from_name(&name), connection: conn });
    }
    Ok(out)
}

pub struct BleLink {
    address: String,
    ch: Option<Characteristic>,
    chunk: usize,
    rx: Option<mpsc::UnboundedReceiver<Vec<u8>>>,
    _session: Option<Session>,
}

impl BleLink {
    pub fn new(address: &str) -> Result<Self, DriverError> {
        Address::from_str(address).map_err(|e| DriverError::Invalid(format!("BLE-Adresse {address}: {e}")))?;
        Ok(BleLink { address: address.into(), ch: None, chunk: 20, rx: None, _session: None })
    }

    async fn ensure(&mut self) -> io::Result<()> {
        if self.ch.is_some() {
            return Ok(());
        }
        let session = Session::new().await.map_err(ioe)?;
        let adapter = session.default_adapter().await.map_err(ioe)?;
        if !adapter.is_powered().await.map_err(ioe)? {
            adapter.set_powered(true).await.map_err(ioe)?;
        }
        let addr = Address::from_str(&self.address).map_err(ioe)?;
        let known = adapter.device_addresses().await.map_err(ioe)?.contains(&addr);
        if !known {
            // BlueZ only connects to devices it has seen: scan briefly
            let events = adapter.discover_devices().await.map_err(ioe)?;
            tokio::pin!(events);
            let _ = tokio::time::timeout(SCAN, async {
                while let Some(e) = events.next().await {
                    if matches!(e, bluer::AdapterEvent::DeviceAdded(a) if a == addr) {
                        break;
                    }
                }
            })
            .await;
        }
        let dev = adapter.device(addr).map_err(ioe)?;
        if !dev.is_connected().await.map_err(ioe)? {
            tokio::time::timeout(CONNECT_TIMEOUT, dev.connect()).await.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "BLE connect"))?.map_err(ioe)?;
        }
        let uuid = bluer::Uuid::parse_str(CHAR_UUID).unwrap();
        let mut found = None;
        // services may take a moment to resolve after connecting
        for _ in 0..20 {
            for s in dev.services().await.map_err(ioe)? {
                for c in s.characteristics().await.map_err(ioe)? {
                    if c.uuid().await.map_err(ioe)? == uuid {
                        found = Some(c);
                    }
                }
            }
            if found.is_some() || dev.is_services_resolved().await.unwrap_or(false) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let ch = found.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "B1-Charakteristik nicht gefunden"))?;
        let mtu = ch.mtu().await.unwrap_or(23);
        self.chunk = mtu.saturating_sub(3).clamp(20, 244);
        let notify = ch.notify().await.map_err(ioe)?;
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            tokio::pin!(notify);
            while let Some(v) = notify.next().await {
                if tx.send(v).is_err() {
                    break;
                }
            }
        });
        info!(address = %self.address, mtu, "B1 BLE connected");
        self.ch = Some(ch);
        self.rx = Some(rx);
        self._session = Some(session);
        Ok(())
    }

    fn reset(&mut self) {
        self.ch = None;
        self.rx = None;
        self._session = None;
    }
}

#[async_trait]
impl Link for BleLink {
    fn is_serial(&self) -> bool {
        false
    }

    async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.ensure().await?;
        let ch = self.ch.clone().unwrap();
        let req = CharacteristicWriteRequest { op_type: WriteOp::Command, ..Default::default() };
        for (i, part) in bytes.chunks(self.chunk).enumerate() {
            if i > 0 {
                tokio::time::sleep(CHUNK_PAUSE).await;
            }
            if let Err(e) = ch.write_ext(part, &req).await {
                self.reset();
                return Err(ioe(e));
            }
        }
        Ok(())
    }

    async fn read(&mut self, wait: Duration) -> io::Result<Vec<u8>> {
        self.ensure().await?;
        let rx = self.rx.as_mut().unwrap();
        let mut out = Vec::new();
        match tokio::time::timeout(wait, rx.recv()).await {
            Ok(Some(v)) => out.extend(v),
            Ok(None) => {
                self.reset();
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "BLE notifications ended"));
            }
            Err(_) => return Ok(out),
        }
        while let Ok(v) = rx.try_recv() {
            out.extend(v);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn prt_b1_ble_serial_from_advertised_name() {
        assert_eq!(super::serial_from_name("B1-I605040132").as_deref(), Some("I605040132"));
        assert_eq!(super::serial_from_name("B1"), None);
    }
}
