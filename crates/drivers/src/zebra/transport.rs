//! Byte transports for `zebra-zpl`: TCP (one connection per job/query), chardev (`/dev/usb/lpN`) and USB (Linux, nusb).
//! Timeouts (spec 8.5): connect 3 s, write 30 s, first response byte 2 s, response end after 200 ms silence, max 64 KiB.
use std::io;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{timeout, Instant};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
pub const FIRST_BYTE_TIMEOUT: Duration = Duration::from_secs(2);
pub const SILENCE: Duration = Duration::from_millis(200);
pub const MAX_RESPONSE: usize = 64 * 1024;

fn timed_out(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, format!("{what} timed out"))
}

/// An open byte stream for one job or query.
pub enum Session {
    Tcp(TcpStream),
    Chardev(tokio::fs::File),
    #[cfg(target_os = "linux")]
    Usb(usb::UsbSession),
}

impl Session {
    pub async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let fut = async {
            match self {
                Session::Tcp(s) => {
                    s.write_all(bytes).await?;
                    s.flush().await
                }
                Session::Chardev(f) => {
                    f.write_all(bytes).await?;
                    f.flush().await
                }
                #[cfg(target_os = "linux")]
                Session::Usb(u) => u.write(bytes).await,
            }
        };
        timeout(WRITE_TIMEOUT, fut).await.map_err(|_| timed_out("write"))?
    }

    /// Reads a response: waits up to 2 s for the first byte, ends after 200 ms of silence,
    /// or as soon as `complete` says the response is whole.
    pub async fn read_response(&mut self, complete: &(dyn Fn(&[u8]) -> bool + Sync)) -> io::Result<Vec<u8>> {
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        let start = Instant::now();
        loop {
            let wait = if out.is_empty() { FIRST_BYTE_TIMEOUT.saturating_sub(start.elapsed()) } else { SILENCE };
            if wait.is_zero() {
                break;
            }
            let n = match timeout(wait, self.read_some(&mut buf)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(n)) => n,
                Ok(Err(e)) if e.kind() == io::ErrorKind::WouldBlock => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    continue;
                }
                Ok(Err(e)) => return Err(e),
                Err(_) => break,
            };
            out.extend_from_slice(&buf[..n]);
            if out.len() >= MAX_RESPONSE {
                out.truncate(MAX_RESPONSE);
                break;
            }
            if complete(&out) {
                break;
            }
        }
        Ok(out)
    }

    async fn read_some(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Session::Tcp(s) => s.read(buf).await,
            Session::Chardev(f) => f.read(buf).await,
            #[cfg(target_os = "linux")]
            Session::Usb(u) => u.read(buf).await,
        }
    }

    pub async fn close(self) {
        if let Session::Tcp(mut s) = self {
            let _ = s.shutdown().await;
        }
    }
}

pub async fn connect_tcp(host: &str, port: u16) -> io::Result<TcpStream> {
    let s = timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port))).await.map_err(|_| timed_out("connect"))??;
    s.set_nodelay(true)?;
    Ok(s)
}

pub async fn open_chardev(path: &str) -> io::Result<tokio::fs::File> {
    tokio::fs::OpenOptions::new().read(true).write(true).open(path).await
}

#[cfg(target_os = "linux")]
pub mod usb {
    //! USB printer class (interface class 7), bulk OUT/IN on the printer interface; `usblp` is detached if bound.
    use std::io;
    use std::time::Duration;

    use nusb::descriptors::TransferType;
    use nusb::transfer::{Bulk, Direction, In, Out};
    use nusb::MaybeFuture;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    pub const ZEBRA_VENDOR: u16 = 0x0A5F;
    const PRINTER_CLASS: u8 = 7;

    fn err(e: impl std::fmt::Display) -> io::Error {
        io::Error::other(e.to_string())
    }

    #[derive(Debug, Clone)]
    pub struct UsbCandidate {
        pub vendor_id: u16,
        pub product_id: u16,
        pub serial: Option<String>,
        pub product: Option<String>,
    }

    pub fn list(vendor: u16) -> Vec<UsbCandidate> {
        match nusb::list_devices().wait() {
            Ok(it) => it
                .filter(|d| d.vendor_id() == vendor)
                .map(|d| UsbCandidate { vendor_id: d.vendor_id(), product_id: d.product_id(), serial: d.serial_number().map(str::to_string), product: d.product_string().map(str::to_string) })
                .collect(),
            Err(_) => vec![],
        }
    }

    pub struct UsbSession {
        writer: nusb::io::EndpointWrite<Bulk>,
        reader: Option<nusb::io::EndpointRead<Bulk>>,
    }

    impl UsbSession {
        /// Opens the device identified by VID/PID(/serial). Several matches without serial → `ambiguous_device`.
        pub async fn open(vendor_id: u16, product_id: u16, serial: Option<&str>) -> io::Result<UsbSession> {
            let all: Vec<_> = nusb::list_devices().await.map_err(err)?.filter(|d| d.vendor_id() == vendor_id && d.product_id() == product_id).collect();
            let matching: Vec<_> = match serial {
                Some(s) => all.into_iter().filter(|d| d.serial_number() == Some(s)).collect(),
                None => all,
            };
            let info = match matching.len() {
                0 => return Err(io::Error::new(io::ErrorKind::NotFound, "usb device not found")),
                1 => matching.into_iter().next().unwrap(),
                _ => return Err(io::Error::other("ambiguous_device: several devices with this VID/PID and no serial")),
            };
            let dev = info.open().await.map_err(err)?;
            let (iface_no, ep_out, ep_in) = {
                let cfg = dev.active_configuration().map_err(err)?;
                let mut found = None;
                for group in cfg.interfaces() {
                    let alt = group.first_alt_setting();
                    if alt.class() != PRINTER_CLASS {
                        continue;
                    }
                    let mut out = None;
                    let mut inp = None;
                    for ep in alt.endpoints() {
                        if ep.transfer_type() != TransferType::Bulk {
                            continue;
                        }
                        match ep.direction() {
                            Direction::Out => out = out.or(Some(ep.address())),
                            Direction::In => inp = inp.or(Some(ep.address())),
                        }
                    }
                    if let Some(o) = out {
                        found = Some((group.interface_number(), o, inp));
                        break;
                    }
                }
                found.ok_or_else(|| io::Error::other("no printer-class interface with bulk OUT endpoint"))?
            };
            let iface = dev.detach_and_claim_interface(iface_no).await.map_err(err)?;
            let writer = iface.endpoint::<Bulk, Out>(ep_out).map_err(err)?.writer(16 * 1024).with_num_transfers(4);
            let reader = match ep_in {
                Some(a) => Some(iface.endpoint::<Bulk, In>(a).map_err(err)?.reader(4096).with_num_transfers(2).with_read_timeout(Duration::from_millis(250))),
                None => None,
            };
            Ok(UsbSession { writer, reader })
        }

        pub async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
            self.writer.write_all(bytes).await?;
            self.writer.flush_end_async().await.map_err(err)
        }

        pub async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match &mut self.reader {
                Some(r) => match r.read(buf).await {
                    Err(e) if e.kind() == io::ErrorKind::TimedOut => Err(io::Error::new(io::ErrorKind::WouldBlock, "no data")),
                    x => x,
                },
                None => Ok(0),
            }
        }
    }
}
