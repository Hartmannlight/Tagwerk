//! NIIMBOT frame format and B1 commands (spec 8.6). Pure functions, no I/O.
//!
//! ```text
//! 55 55 | CMD | LEN | DATA[LEN] | CHK | AA AA      CHK = XOR(CMD, LEN, DATA…)
//! ```

/// One decoded frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Packet {
    pub cmd: u8,
    pub data: Vec<u8>,
}

impl Packet {
    pub fn new(cmd: u8, data: &[u8]) -> Self {
        Packet { cmd, data: data.to_vec() }
    }
    pub fn encode(&self) -> Vec<u8> {
        let len = self.data.len() as u8;
        let mut chk = self.cmd ^ len;
        for b in &self.data {
            chk ^= b;
        }
        let mut out = Vec::with_capacity(self.data.len() + 7);
        out.extend_from_slice(&[0x55, 0x55, self.cmd, len]);
        out.extend_from_slice(&self.data);
        out.extend_from_slice(&[chk, 0xAA, 0xAA]);
        out
    }
    /// Opcodes a printer uses to reject a command (spec 8.6).
    pub fn is_rejection(&self) -> bool {
        self.cmd == 0x00 || self.cmd == 0xDB
    }
    /// u16 big-endian at `at`.
    pub fn u16_at(&self, at: usize) -> Option<u16> {
        Some(u16::from_be_bytes([*self.data.get(at)?, *self.data.get(at + 1)?]))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FrameError {
    #[error("bad checksum in frame {cmd:#04x}")]
    Checksum { cmd: u8 },
    #[error("bad trailer in frame {cmd:#04x}")]
    Trailer { cmd: u8 },
}

/// Stream decoder: handles fragmented and coalesced reads. Bytes before a `55 55` header are skipped.
#[derive(Debug, Default)]
pub struct Decoder {
    buf: Vec<u8>,
}

impl Decoder {
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// Next complete frame, `Ok(None)` if more bytes are needed.
    pub fn next(&mut self) -> Result<Option<Packet>, FrameError> {
        // resync to the header
        match self.buf.windows(2).position(|w| w == [0x55, 0x55]) {
            Some(0) => {}
            Some(i) => {
                self.buf.drain(..i);
            }
            None => {
                // keep a trailing 0x55 that may start the next header
                let keep = usize::from(self.buf.last() == Some(&0x55));
                let n = self.buf.len() - keep;
                self.buf.drain(..n);
                return Ok(None);
            }
        }
        if self.buf.len() < 4 {
            return Ok(None);
        }
        let cmd = self.buf[2];
        let len = self.buf[3] as usize;
        let total = 4 + len + 3;
        if self.buf.len() < total {
            return Ok(None);
        }
        let frame: Vec<u8> = self.buf.drain(..total).collect();
        let data = frame[4..4 + len].to_vec();
        let mut chk = cmd ^ len as u8;
        for b in &data {
            chk ^= b;
        }
        if frame[4 + len] != chk {
            return Err(FrameError::Checksum { cmd });
        }
        if frame[5 + len..] != [0xAA, 0xAA] {
            return Err(FrameError::Trailer { cmd });
        }
        Ok(Some(Packet { cmd, data }))
    }
}

// ---------------------------------------------------------------- commands (spec 8.6 "Ablauf")

pub const MODEL_B1: u16 = 0x1000;

/// Info sub-commands for `40` (answer opcode = 0x40 + sub).
pub mod info {
    pub const LABEL_TYPE: u8 = 0x03;
    pub const AUTO_SHUTDOWN: u8 = 0x07;
    pub const DEVICE_TYPE: u8 = 0x08;
    pub const SOFT_VERSION: u8 = 0x09;
    pub const BATTERY: u8 = 0x0A;
    pub const SERIAL: u8 = 0x0B;
    pub const HARD_VERSION: u8 = 0x0C;
    pub const UNKNOWN_0D: u8 = 0x0D;
}

/// Connect `C1 01`; over serial the frame gets a leading `03` byte.
pub fn connect(serial: bool) -> Vec<u8> {
    let mut out = if serial { vec![0x03] } else { vec![] };
    out.extend(Packet::new(0xC1, &[0x01]).encode());
    out
}
pub fn info(sub: u8) -> Packet {
    Packet::new(0x40, &[sub])
}
pub fn heartbeat(kind: u8) -> Packet {
    Packet::new(0xDC, &[kind])
}
pub fn set_density(d: u8) -> Packet {
    Packet::new(0x21, &[d])
}
pub fn set_label_type(t: u8) -> Packet {
    Packet::new(0x23, &[t])
}
pub fn print_start(total_pages: u16) -> Packet {
    let p = total_pages.to_be_bytes();
    Packet::new(0x01, &[p[0], p[1], 0, 0, 0, 0, 0])
}
pub fn page_start() -> Packet {
    Packet::new(0x03, &[0x01])
}
pub fn page_size(rows: u16, cols: u16) -> Packet {
    let r = rows.to_be_bytes();
    let c = cols.to_be_bytes();
    Packet::new(0x13, &[r[0], r[1], c[0], c[1], 0x00, 0x01])
}
pub fn page_end() -> Packet {
    Packet::new(0xE3, &[0x01])
}
pub fn print_status() -> Packet {
    Packet::new(0xA3, &[0x01])
}
pub fn print_end() -> Packet {
    Packet::new(0xF3, &[0x01])
}
pub fn rfid_info() -> Packet {
    Packet::new(0x1A, &[0x01])
}

/// Expected answer opcode for a request (spec 8.6: request + 1 unless stated).
pub fn answer_of(req: &Packet) -> u8 {
    match req.cmd {
        0x40 => 0x40 + req.data.first().copied().unwrap_or(0),
        0xA5 => 0xB5,
        0xA3 => 0xB3,
        0xDC => match req.data.first() {
            Some(4) => 0xD9,
            Some(1) => 0xDD,
            Some(2) => 0xDE,
            Some(3) => 0xDF,
            _ => 0xDD,
        },
        0x21 => 0x31,
        0x23 => 0x33,
        0x1A => 0x1B,
        c => c.wrapping_add(1),
    }
}

/// Model from a `48` answer: big-endian; a one-byte value is shifted left by 8 (spec 8.6 step 3).
pub fn parse_model(p: &Packet) -> Option<u16> {
    match p.data.len() {
        1 => Some((p.data[0] as u16) << 8),
        n if n >= 2 => p.u16_at(0),
        _ => None,
    }
}

/// Version answers (`49`, `4C`): u16 BE → "major.minor" with two-digit minor (0x0613 → "6.19").
pub fn parse_version(p: &Packet) -> Option<String> {
    let v = p.u16_at(0)?;
    Some(format!("{}.{:02}", v >> 8, v & 0xFF))
}

/// Battery answer `4A`: level 0..4 → percent.
pub fn parse_battery(p: &Packet) -> Option<f64> {
    p.data.first().map(|&l| (l.min(4) as f64) * 25.0)
}

/// RFID roll info (`1B`): uuid, barcode, serial, total, used, type. `None` if no tag/roll.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollInfo {
    pub uuid: String,
    pub barcode: String,
    pub serial: String,
    pub total: u16,
    pub used: u16,
    pub label_type: u8,
}

pub fn parse_rfid(p: &Packet) -> Option<RollInfo> {
    let d = &p.data;
    if d.len() < 9 || d[0] == 0 {
        return None;
    }
    let uuid = d[..8].iter().map(|b| format!("{b:02X}")).collect::<String>();
    let mut i = 8;
    let lstr = |i: &mut usize| -> Option<String> {
        let n = *d.get(*i)? as usize;
        let s = String::from_utf8_lossy(d.get(*i + 1..*i + 1 + n)?).to_string();
        *i += 1 + n;
        Some(s)
    };
    let barcode = lstr(&mut i)?;
    let serial = lstr(&mut i)?;
    let total = u16::from_be_bytes([*d.get(i)?, *d.get(i + 1)?]);
    let used = u16::from_be_bytes([*d.get(i + 2)?, *d.get(i + 3)?]);
    let label_type = *d.get(i + 4)?;
    Some(RollInfo { uuid, barcode, serial, total, used, label_type })
}

/// Heartbeat `DD` (13 data bytes on the B1): lid, battery level, paper, RFID state. [HW-VERIFY]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Heartbeat {
    pub lid_open: bool,
    pub power_level: u8,
    pub paper_out: bool,
}

pub fn parse_heartbeat(p: &Packet) -> Option<Heartbeat> {
    if p.cmd != 0xDD || p.data.len() != 13 {
        return None;
    }
    Some(Heartbeat { lid_open: p.data[9] != 0, power_level: p.data[10], paper_out: p.data[11] != 0 })
}

// ---------------------------------------------------------------- rows (spec 8.6 "Zeilenkodierung")

pub const MAX_WIDTH: u32 = 384;
pub const MAX_REPEAT: usize = 200;

/// Row packets for one page: identical consecutive rows are merged (max. 200 repetitions);
/// blank rows → `84 [y][rep]`, rows with content → `85 [y][00][count lo][count hi][rep][row bytes]`.
pub fn encode_rows(width: u32, height: u32, stride: u32, data: &[u8]) -> Vec<Packet> {
    let row_bytes = width.div_ceil(8) as usize;
    // mask padding bits on the right (white)
    let tail_mask: u8 = if width % 8 == 0 { 0xFF } else { 0xFF << (8 - width % 8) };
    let row = |y: u32| -> Vec<u8> {
        let s = (y * stride) as usize;
        let mut r = data[s..s + row_bytes].to_vec();
        if let Some(last) = r.last_mut() {
            *last &= tail_mask;
        }
        r
    };
    let mut out = Vec::new();
    let mut y = 0u32;
    while y < height {
        let r = row(y);
        let mut rep = 1usize;
        while rep < MAX_REPEAT && y + (rep as u32) < height && row(y + rep as u32) == r {
            rep += 1;
        }
        let yb = (y as u16).to_be_bytes();
        let count: u32 = r.iter().map(|b| b.count_ones()).sum();
        if count == 0 {
            out.push(Packet::new(0x84, &[yb[0], yb[1], rep as u8]));
        } else {
            let mut d = vec![yb[0], yb[1], 0x00, (count & 0xFF) as u8, (count >> 8) as u8, rep as u8];
            d.extend_from_slice(&r);
            out.push(Packet::new(0x85, &d));
        }
        y += rep as u32;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        s.split_whitespace().map(|h| u8::from_str_radix(h, 16).unwrap()).collect()
    }

    #[test]
    fn prt_b1_golden_request_frames() {
        assert_eq!(connect(true), hex("03 55 55 C1 01 01 C1 AA AA"));
        assert_eq!(connect(false), hex("55 55 C1 01 01 C1 AA AA"));
        assert_eq!(info(info::DEVICE_TYPE).encode(), hex("55 55 40 01 08 49 AA AA"));
        assert_eq!(heartbeat(4).encode(), hex("55 55 DC 01 04 D9 AA AA"));
        assert_eq!(set_density(3).encode(), hex("55 55 21 01 03 23 AA AA"));
        assert_eq!(set_label_type(1).encode(), hex("55 55 23 01 01 23 AA AA"));
        assert_eq!(print_start(2).encode(), hex("55 55 01 07 00 02 00 00 00 00 00 04 AA AA"));
        assert_eq!(page_start().encode(), hex("55 55 03 01 01 03 AA AA"));
        assert_eq!(page_size(240, 384).encode(), hex("55 55 13 06 00 F0 01 80 00 01 65 AA AA"));
        assert_eq!(page_end().encode(), hex("55 55 E3 01 01 E3 AA AA"));
        assert_eq!(print_status().encode(), hex("55 55 A3 01 01 A3 AA AA"));
        assert_eq!(print_end().encode(), hex("55 55 F3 01 01 F3 AA AA"));
    }

    /// Answers recorded from a real B1 (serial I605040132, 2026-12-06).
    #[test]
    fn prt_b1_golden_real_answers() {
        let mut d = Decoder::default();
        d.push(&hex("55 55 C2 01 03 C0 AA AA 55 55 48 02 10 00 5A AA AA"));
        assert_eq!(d.next().unwrap(), Some(Packet::new(0xC2, &[0x03])));
        let model = d.next().unwrap().unwrap();
        assert_eq!(parse_model(&model), Some(MODEL_B1));
        assert_eq!(d.next().unwrap(), None);

        d.push(&hex("55 55 4B 0A 49 36 30 35 30 34 30 31 33 32 3F AA AA"));
        assert_eq!(String::from_utf8(d.next().unwrap().unwrap().data).unwrap(), "I605040132");
        d.push(&hex("55 55 49 02 06 13 5E AA AA 55 55 4A 01 03 48 AA AA"));
        assert_eq!(parse_version(&d.next().unwrap().unwrap()).as_deref(), Some("6.19"));
        assert_eq!(parse_battery(&d.next().unwrap().unwrap()), Some(75.0));

        d.push(&hex("55 55 DD 0D 1E DC 00 62 00 62 00 00 46 00 03 00 01 56 AA AA"));
        let hb = parse_heartbeat(&d.next().unwrap().unwrap()).unwrap();
        assert_eq!(hb, Heartbeat { lid_open: false, power_level: 3, paper_out: false });

        d.push(&hex("55 55 1B 32 88 1D 39 75 C7 1B 10 80 09 30 36 31 36 32 35 31 30 38 10 50 5A 31 49 33 32 34 33 30 33 30 30 32 34 35 37 00 60 00 03 01 00 50 88 1D 39 75 C7 1B 10 80 4E AA AA"));
        let roll = parse_rfid(&d.next().unwrap().unwrap()).unwrap();
        assert_eq!((roll.barcode.as_str(), roll.total, roll.used, roll.label_type), ("061625108", 96, 3, 1));
    }

    #[test]
    fn prt_b1_decoder_fragments_garbage_and_errors() {
        let bytes = Packet::new(0x31, &[0x01]).encode();
        let mut d = Decoder::default();
        d.push(&[0x00, 0x13]); // garbage before the header is skipped
        for b in &bytes {
            assert_eq!(d.next().unwrap(), None);
            d.push(&[*b]);
        }
        assert_eq!(d.next().unwrap(), Some(Packet::new(0x31, &[0x01])));

        let mut bad = Packet::new(0x31, &[0x01]).encode();
        bad[5] ^= 0xFF;
        let mut d = Decoder::default();
        d.push(&bad);
        assert_eq!(d.next(), Err(FrameError::Checksum { cmd: 0x31 }));

        let mut bad = Packet::new(0x31, &[0x01]).encode();
        bad[7] = 0x00;
        let mut d = Decoder::default();
        d.push(&bad);
        assert_eq!(d.next(), Err(FrameError::Trailer { cmd: 0x31 }));
        assert!(Packet::new(0xDB, &[1]).is_rejection() && Packet::new(0x00, &[]).is_rejection());
    }

    #[test]
    fn prt_b1_rows_merge_blank_content_and_padding() {
        // 12 dots wide (stride 2), 5 rows: blank, blank, content, content, content-with-padding-noise
        let data = vec![0, 0, 0, 0, 0xF0, 0x80, 0xF0, 0x80, 0xF0, 0x8F];
        let rows = encode_rows(12, 5, 2, &data);
        assert_eq!(rows[0], Packet::new(0x84, &[0, 0, 2]));
        // padding bits (right of dot 12) are cleared, so row 4 equals rows 2-3
        assert_eq!(rows[1], Packet::new(0x85, &[0, 2, 0, 5, 0, 3, 0xF0, 0x80]));
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn prt_b1_rows_repeat_limit_200() {
        let rows = encode_rows(8, 450, 1, &vec![0u8; 450]);
        let reps: Vec<u8> = rows.iter().map(|p| p.data[2]).collect();
        assert_eq!(reps, vec![200, 200, 50]);
        let ys: Vec<u16> = rows.iter().map(|p| p.u16_at(0).unwrap()).collect();
        assert_eq!(ys, vec![0, 200, 400]);
    }

    #[test]
    fn prt_b1_answer_opcodes() {
        assert_eq!(answer_of(&info(info::SERIAL)), 0x4B);
        assert_eq!(answer_of(&heartbeat(4)), 0xD9);
        assert_eq!(answer_of(&print_start(1)), 0x02);
        assert_eq!(answer_of(&page_size(1, 8)), 0x14);
        assert_eq!(answer_of(&page_end()), 0xE4);
        assert_eq!(answer_of(&print_status()), 0xB3);
        assert_eq!(answer_of(&print_end()), 0xF4);
        assert_eq!(answer_of(&set_density(3)), 0x31);
    }
}
