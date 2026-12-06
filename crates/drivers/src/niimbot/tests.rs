//! Print flow against a simulated B1 (answers modelled on the recorded real device).
use std::collections::VecDeque;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tagwerk_protocol::{Confirmation, Connection, JsonMap, PrinterState};

use super::link::Link;
use super::proto::{Decoder, Packet};
use super::*;

#[derive(Default)]
struct FakeState {
    model: u16,
    /// requests seen (cmd, data)
    log: Vec<Packet>,
    rows: usize,
    pages_ended: u16,
    printed: u16,
    /// number of A3 polls that still report the old count (printing takes time)
    lag: u32,
    lag_left: u32,
    /// drop the link after this many printed pages
    die_after_pages: Option<u16>,
    reject_print_start: bool,
    lid_open: bool,
    dead: bool,
    out: VecDeque<u8>,
    connects: u32,
}

struct FakeLink {
    st: Arc<Mutex<FakeState>>,
    dec: Decoder,
}

fn answer(st: &mut FakeState, p: &Packet) -> Option<Packet> {
    let ok = |cmd: u8| Some(Packet::new(cmd, &[1]));
    match p.cmd {
        0xC1 => {
            st.connects += 1;
            Some(Packet::new(0xC2, &[3]))
        }
        0xA5 => Some(Packet::new(0xB5, &[0x30, 0x30, 0x03])),
        0x40 => match p.data[0] {
            0x08 => Some(Packet::new(0x48, &st.model.to_be_bytes())),
            0x0B => Some(Packet::new(0x4B, b"I605040132")),
            0x09 => Some(Packet::new(0x49, &[0x06, 0x13])),
            0x0A => Some(Packet::new(0x4A, &[3])),
            s => Some(Packet::new(0x40 + s, &[1])),
        },
        0xDC if p.data[0] == 4 => Some(Packet::new(0xD9, &[0x1E, 0xDC, 0x03, 0x46, 0, 0, 1, 0, 0])),
        0xDC => Some(Packet::new(0xDD, &[0x1E, 0xDC, 0, 0x62, 0, 0x62, 0, 0, 0x46, st.lid_open as u8, 3, 0, 1])),
        0x21 => ok(0x31),
        0x23 => ok(0x33),
        0x01 if st.reject_print_start => Some(Packet::new(0xDB, &[0x01])),
        0x01 => ok(0x02),
        0x03 => ok(0x04),
        0x13 => ok(0x14),
        0x84 | 0x85 => {
            st.rows += 1;
            None
        }
        0xE3 => {
            st.pages_ended += 1;
            st.lag_left = st.lag;
            ok(0xE4)
        }
        0xA3 => {
            if st.lag_left > 0 {
                st.lag_left -= 1;
            } else {
                st.printed = st.pages_ended;
            }
            // report the count, then the link dies (e.g. cable pulled)
            if let Some(n) = st.die_after_pages {
                if st.printed >= n {
                    st.dead = true;
                }
            }
            let b = st.printed.to_be_bytes();
            Some(Packet::new(0xB3, &[b[0], b[1], 100, 100, 0, 0, 0, 0, 0, 0]))
        }
        0xF3 => ok(0xF4),
        _ => Some(Packet::new(0x00, &[])),
    }
}

#[async_trait]
impl Link for FakeLink {
    fn is_serial(&self) -> bool {
        true
    }
    async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let mut st = self.st.lock().unwrap();
        if st.dead {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "gone"));
        }
        let b = if bytes.first() == Some(&0x03) { &bytes[1..] } else { bytes };
        self.dec.push(b);
        while let Some(p) = self.dec.next().unwrap() {
            st.log.push(p.clone());
            if let Some(a) = answer(&mut st, &p) {
                st.out.extend(a.encode());
            }
        }
        Ok(())
    }
    async fn read(&mut self, wait: Duration) -> io::Result<Vec<u8>> {
        let bytes: Vec<u8> = {
            let mut st = self.st.lock().unwrap();
            if st.dead && st.out.is_empty() {
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "gone"));
            }
            // deliver in two fragments to exercise the decoder
            let n = st.out.len().min(5).max(st.out.len() / 2);
            st.out.drain(..n).collect()
        };
        if bytes.is_empty() {
            tokio::time::sleep(wait).await;
        }
        Ok(bytes)
    }
}

fn driver(st: &Arc<Mutex<FakeState>>) -> NiimbotDriver {
    let st = st.clone();
    NiimbotDriver::with_links(Arc::new(move |_c: &Connection| Ok(Box::new(FakeLink { st: st.clone(), dec: Decoder::default() }) as Box<dyn Link>)))
}

fn state() -> Arc<Mutex<FakeState>> {
    Arc::new(Mutex::new(FakeState { model: proto::MODEL_B1, lag: 2, ..Default::default() }))
}

const CONN: Connection = Connection::Serial { path: String::new(), baud: None };

#[derive(Default)]
struct Rec(Mutex<Vec<(u32, Confirmation)>>);
impl ProgressSink for Rec {
    fn progress(&self, labels_done: u32, _b: u64, c: Confirmation) {
        self.0.lock().unwrap().push((labels_done, c));
    }
}

fn label(w: u32, h: u32) -> MonoBitmap {
    let mut b = MonoBitmap::new(w, h, 203);
    for x in 0..w {
        b.set(x, 0, true);
        b.set(x, h - 1, true);
    }
    b
}

fn payload(pages: Vec<MonoBitmap>, sequence: Vec<usize>, settings: serde_json::Value) -> PrintPayload {
    PrintPayload { kind: PrintKind::Raster { dpi: 203, pages, sequence }, job_settings: settings.as_object().unwrap().clone() }
}

#[tokio::test(start_paused = true)]
async fn prt_b1_identify_rejects_other_models() {
    let st = state();
    let d = driver(&st);
    let mut dev = d.open(&CONN).await.unwrap();
    let id = dev.identify().await.unwrap();
    assert_eq!((id.serial.as_deref(), id.firmware.as_deref()), (Some("I605040132"), Some("6.19")));

    st.lock().unwrap().model = 0x1001; // e.g. B1 Pro or another model
    let mut other = driver(&st).open(&CONN).await.unwrap();
    assert!(matches!(other.identify().await, Err(DriverError::Unsupported(_))));
}

#[tokio::test(start_paused = true)]
async fn prt_b1_print_sequence_device_confirmation_and_settings() {
    let st = state();
    let mut dev = driver(&st).open(&CONN).await.unwrap();
    let rec = Rec::default();
    let out = dev.print(&payload(vec![label(384, 240), label(320, 200)], vec![0, 1, 0], serde_json::json!({ "density": 5, "labelType": "mark" })), &rec).await.unwrap();
    assert_eq!(out.labels_done, 3);
    assert_eq!(out.confirmation, Confirmation::Device);
    assert_eq!(rec.0.lock().unwrap().iter().map(|x| x.0).collect::<Vec<_>>(), vec![1, 2, 3]);

    let s = st.lock().unwrap();
    let cmds: Vec<u8> = s.log.iter().map(|p| p.cmd).filter(|c| !matches!(c, 0x84 | 0x85 | 0xA3)).collect();
    // connect, A5, model, serial, firmware, DC 04, density, label type, start, 3× (page start, size, end), end
    assert_eq!(cmds, vec![0xC1, 0xA5, 0x40, 0x40, 0x40, 0xDC, 0x21, 0x23, 0x01, 0x03, 0x13, 0xE3, 0x03, 0x13, 0xE3, 0x03, 0x13, 0xE3, 0xF3]);
    let find = |c: u8| s.log.iter().find(|p| p.cmd == c).unwrap().data.clone();
    assert_eq!(find(0x21), vec![5]);
    assert_eq!(find(0x23), vec![2]);
    assert_eq!(find(0x01), vec![0, 3, 0, 0, 0, 0, 0]);
    assert_eq!(find(0x13), vec![0, 240, 1, 128, 0, 1]);
    // F3 only after the printer reported all 3 pages
    let end_at = s.log.iter().position(|p| p.cmd == 0xF3).unwrap();
    let last_poll = s.log.iter().rposition(|p| p.cmd == 0xA3).unwrap();
    assert!(last_poll < end_at && s.printed == 3);
    // top/bottom rows black, blank rows merged (max 200): 240 rows → 4 packets, 200 rows → 3 packets
    assert_eq!(s.rows, 4 + 3 + 4);
}

#[tokio::test(start_paused = true)]
async fn prt_b1_errors_before_start_are_safe_after_start_unknown() {
    // too wide → safe, nothing sent
    let st = state();
    let mut dev = driver(&st).open(&CONN).await.unwrap();
    let e = dev.print(&payload(vec![label(400, 10)], vec![0], serde_json::json!({})), &Rec::default()).await.unwrap_err();
    assert!(e.safe && e.code == "invalid_page");
    assert!(st.lock().unwrap().log.is_empty());

    // print start rejected → safe
    st.lock().unwrap().reject_print_start = true;
    let e = dev.print(&payload(vec![label(384, 10)], vec![0], serde_json::json!({})), &Rec::default()).await.unwrap_err();
    assert!(e.safe, "{e:?}");

    // link dies after 1 of 3 pages → not safe, labels_done from the page counter
    let st = state();
    st.lock().unwrap().die_after_pages = Some(1);
    let mut dev = driver(&st).open(&CONN).await.unwrap();
    let e = dev.print(&payload(vec![label(384, 10)], vec![0, 0, 0], serde_json::json!({})), &Rec::default()).await.unwrap_err();
    assert!(!e.safe);
    assert_eq!(e.labels_done, 1);
}

#[tokio::test(start_paused = true)]
async fn prt_b1_status_reports_lid_battery_and_reconnects() {
    let st = state();
    let mut dev = driver(&st).open(&CONN).await.unwrap();
    let s = dev.status().await.unwrap();
    assert_eq!(s.state, PrinterState::Ready);
    assert_eq!(s.battery_percent, Some(75.0));
    assert_eq!(s.firmware.as_deref(), Some("6.19"));

    st.lock().unwrap().lid_open = true;
    let s = dev.status().await.unwrap();
    assert_eq!(s.state, PrinterState::Attention);

    // link breaks → offline; next status reconnects
    st.lock().unwrap().dead = true;
    assert_eq!(dev.status().await.unwrap().state, PrinterState::Offline);
    {
        let mut s = st.lock().unwrap();
        s.dead = false;
        s.lid_open = false;
    }
    assert_eq!(dev.status().await.unwrap().state, PrinterState::Ready);
    assert_eq!(st.lock().unwrap().connects, 2);
    let _ = JsonMap::new();
}
