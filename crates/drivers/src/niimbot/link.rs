//! Byte links for `niimbot-b1` (spec 8.6 "Verbindungen") and a request/answer layer on top.
//! Serial: 115200 8N1 raw termios (USB CDC-ACM, e.g. `/dev/ttyACM0`). BLE lives in `ble.rs` (feature `ble`).
use std::io;
use std::time::Duration;

use async_trait::async_trait;
use tokio::time::Instant;

use super::proto::{answer_of, Decoder, Packet};

pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(2);

#[async_trait]
pub trait Link: Send {
    /// Serial links prefix the connect frame with `03` (spec 8.6 step 1).
    fn is_serial(&self) -> bool;
    async fn write(&mut self, bytes: &[u8]) -> io::Result<()>;
    /// Bytes received within `wait` (empty = nothing arrived).
    async fn read(&mut self, wait: Duration) -> io::Result<Vec<u8>>;
}

/// Request/answer on a link. Unsolicited frames are skipped.
pub struct Conn {
    link: Box<dyn Link>,
    dec: Decoder,
    pub bytes_sent: u64,
}

#[derive(Debug, thiserror::Error)]
pub enum ConnError {
    #[error("io: {0}")]
    Io(#[from] io::Error),
    #[error("frame: {0}")]
    Frame(#[from] super::proto::FrameError),
    #[error("no answer to {0:#04x}")]
    Timeout(u8),
    #[error("command {0:#04x} rejected")]
    Rejected(u8),
    #[error("printer reports error {0}")]
    PrinterError(u8),
}

impl Conn {
    pub fn new(link: Box<dyn Link>) -> Self {
        Conn { link, dec: Decoder::default(), bytes_sent: 0 }
    }
    pub fn is_serial(&self) -> bool {
        self.link.is_serial()
    }

    pub async fn send_raw(&mut self, bytes: &[u8]) -> Result<(), ConnError> {
        self.link.write(bytes).await?;
        self.bytes_sent += bytes.len() as u64;
        Ok(())
    }
    pub async fn send(&mut self, p: &Packet) -> Result<(), ConnError> {
        self.send_raw(&p.encode()).await
    }

    /// Waits for a frame with opcode `answer` (or a rejection) for up to `wait`.
    pub async fn expect(&mut self, answer: u8, req: u8, wait: Duration) -> Result<Packet, ConnError> {
        let deadline = Instant::now() + wait;
        loop {
            while let Some(p) = self.dec.next()? {
                if p.cmd == answer {
                    return Ok(p);
                }
                if p.is_rejection() {
                    return Err(ConnError::Rejected(req));
                }
                tracing::debug!(cmd = p.cmd, "skipping unsolicited frame");
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(ConnError::Timeout(req));
            }
            let b = self.link.read(left.min(Duration::from_millis(100))).await?;
            self.dec.push(&b);
        }
    }

    pub async fn request(&mut self, p: &Packet) -> Result<Packet, ConnError> {
        self.discard().await?;
        self.send(p).await?;
        self.expect(answer_of(p), p.cmd, ANSWER_TIMEOUT).await
    }

    /// Requests whose answer must confirm with `01` (density, label type, print/page start/end).
    pub async fn confirm(&mut self, p: &Packet) -> Result<Packet, ConnError> {
        let a = self.request(p).await?;
        if a.data.first() == Some(&0) {
            return Err(ConnError::Rejected(p.cmd));
        }
        Ok(a)
    }

    /// Drops stale bytes (late answers) before a new request.
    async fn discard(&mut self) -> Result<(), ConnError> {
        let stale = self.link.read(Duration::from_millis(1)).await?;
        if !stale.is_empty() {
            self.dec = Decoder::default();
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- serial (unix)

#[cfg(unix)]
pub mod serial {
    use super::*;
    use std::fs::{File, OpenOptions};
    use std::io::{Read, Write};
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;
    use std::sync::{Arc, Mutex};

    pub struct SerialLink {
        f: Arc<Mutex<File>>,
    }

    impl SerialLink {
        pub fn open(path: &str, baud: u32) -> io::Result<Self> {
            let f = OpenOptions::new().read(true).write(true).custom_flags(libc::O_NOCTTY).open(path)?;
            raw_mode(&f, baud)?;
            // exclusive: a second opener (e.g. a probing discovery) gets EBUSY
            unsafe {
                libc::ioctl(f.as_raw_fd(), libc::TIOCEXCL);
            }
            Ok(SerialLink { f: Arc::new(Mutex::new(f)) })
        }
    }

    fn raw_mode(f: &File, baud: u32) -> io::Result<()> {
        let fd = f.as_raw_fd();
        unsafe {
            let mut t: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(fd, &mut t) != 0 {
                return Err(io::Error::last_os_error());
            }
            libc::cfmakeraw(&mut t);
            let speed = match baud {
                9600 => libc::B9600,
                57600 => libc::B57600,
                230400 => libc::B230400,
                _ => libc::B115200,
            };
            libc::cfsetispeed(&mut t, speed);
            libc::cfsetospeed(&mut t, speed);
            t.c_cflag |= libc::CLOCAL | libc::CREAD;
            t.c_cflag &= !(libc::CSTOPB | libc::PARENB | libc::CRTSCTS);
            // non-blocking-ish reads: return after 100 ms without data
            t.c_cc[libc::VMIN] = 0;
            t.c_cc[libc::VTIME] = 1;
            if libc::tcsetattr(fd, libc::TCSANOW, &t) != 0 {
                return Err(io::Error::last_os_error());
            }
            libc::tcflush(fd, libc::TCIOFLUSH);
        }
        Ok(())
    }

    #[async_trait]
    impl Link for SerialLink {
        fn is_serial(&self) -> bool {
            true
        }
        async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
            let f = self.f.clone();
            let b = bytes.to_vec();
            tokio::task::spawn_blocking(move || {
                let mut f = f.lock().unwrap();
                f.write_all(&b)?;
                f.flush()
            })
            .await
            .map_err(io::Error::other)?
        }
        async fn read(&mut self, wait: Duration) -> io::Result<Vec<u8>> {
            let f = self.f.clone();
            tokio::task::spawn_blocking(move || {
                let deadline = std::time::Instant::now() + wait;
                let mut f = f.lock().unwrap();
                let mut out = Vec::new();
                let mut buf = [0u8; 512];
                loop {
                    let n = f.read(&mut buf)?; // returns after ≤ 100 ms (VTIME)
                    out.extend_from_slice(&buf[..n]);
                    if (n == 0 && !out.is_empty()) || std::time::Instant::now() >= deadline {
                        return Ok(out);
                    }
                    if n > 0 && n < buf.len() {
                        return Ok(out);
                    }
                }
            })
            .await
            .map_err(io::Error::other)?
        }
    }
}
