//! ZPL encoding and response parsing for `zebra-zpl` (spec 8.5). Pure functions, no I/O.
use std::collections::BTreeMap;
use std::io::Write;

use base64::Engine;
use flate2::{write::ZlibEncoder, Compression};

use crate::MonoBitmap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GraphicEncoding {
    Z64,
    Hex,
}

impl GraphicEncoding {
    pub fn from_setting(v: Option<&serde_json::Value>) -> GraphicEncoding {
        match v.and_then(|v| v.as_str()) {
            Some("hex") => GraphicEncoding::Hex,
            _ => GraphicEncoding::Z64,
        }
    }
}

/// CRC-16/CCITT (XModem): polynomial 0x1021, initial value 0x0000, no reflection, no final xor.
pub fn crc16_ccitt(data: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ 0x1021 } else { crc << 1 };
        }
    }
    crc
}

/// `:Z64:<base64(zlib(data))>:<CRC>` – the field data of `^GFA`.
pub fn z64(data: &[u8]) -> String {
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
    enc.write_all(data).expect("in-memory write");
    let compressed = enc.finish().expect("in-memory zlib");
    let b64 = base64::engine::general_purpose::STANDARD.encode(compressed);
    let crc = crc16_ccitt(b64.as_bytes());
    format!(":Z64:{b64}:{crc:04X}")
}

/// Inverse of [`z64`]; verifies the CRC. Used by tests and the ZPL simulator.
pub fn decode_z64(field: &str) -> Result<Vec<u8>, String> {
    let rest = field.strip_prefix(":Z64:").ok_or("missing :Z64: prefix")?;
    let (b64, crc) = rest.rsplit_once(':').ok_or("missing CRC")?;
    let want = u16::from_str_radix(crc.trim(), 16).map_err(|e| format!("crc: {e}"))?;
    let got = crc16_ccitt(b64.as_bytes());
    if want != got {
        return Err(format!("crc mismatch: {want:04X} != {got:04X}"));
    }
    let compressed = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| format!("base64: {e}"))?;
    let mut out = Vec::new();
    let mut dec = flate2::write::ZlibDecoder::new(&mut out);
    dec.write_all(&compressed).map_err(|e| format!("zlib: {e}"))?;
    dec.finish().map_err(|e| format!("zlib: {e}"))?;
    Ok(out)
}

fn hex(data: &[u8]) -> String {
    let mut s = String::with_capacity(data.len() * 2);
    for b in data {
        s.push_str(&format!("{b:02X}"));
    }
    s
}

/// One `^XA…^XZ` format for one page printed `copies` times (spec 8.5 "Druck (Raster)").
/// `x_offset` shifts the graphic for centered media; `^PW` covers offset + width so nothing is clipped.
pub fn label_format(page: &MonoBitmap, copies: u32, x_offset: u32, enc: GraphicEncoding) -> String {
    let bytes = page.data.len();
    let field = match enc {
        GraphicEncoding::Z64 => z64(&page.data),
        GraphicEncoding::Hex => hex(&page.data),
    };
    format!(
        "^XA\n^PW{pw}\n^LL{ll}\n^LH0,0\n^FO{x},0^GFA,{bytes},{bytes},{stride},{field}\n^FS\n^PQ{copies},0,1,Y\n^XZ\n",
        pw = x_offset + page.width_dots,
        ll = page.height_dots,
        x = x_offset,
        stride = page.stride,
    )
}

/// Consecutive equal page indexes in `sequence` become one group with `^PQ n`.
pub fn group_sequence(sequence: &[usize]) -> Vec<(usize, u32)> {
    let mut out: Vec<(usize, u32)> = vec![];
    for &p in sequence {
        match out.last_mut() {
            Some((last, n)) if *last == p => *n += 1,
            _ => out.push((p, 1)),
        }
    }
    out
}

pub fn x_offset(print_width_dots: u32, page_width_dots: u32, centered: bool) -> u32 {
    if centered && print_width_dots > page_width_dots {
        (print_width_dots - page_width_dots) / 2
    } else {
        0
    }
}

// ------------------------------------------------------------------------------------------------ responses

/// Splits a response into the STX…ETX framed lines (frames without STX are taken as-is).
pub fn frames(resp: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(resp);
    let mut out = vec![];
    for part in text.split('\u{3}') {
        let p = part.trim_matches(|c: char| c == '\r' || c == '\n');
        let p = p.rsplit('\u{2}').next().unwrap_or(p).trim();
        if !p.is_empty() {
            out.push(p.to_string());
        }
    }
    out
}

/// `~HI` → `MODEL,VERSION,DPMM,MEMORY[,options]`.
#[derive(Debug, Clone, PartialEq)]
pub struct HostIdentification {
    pub model: String,
    pub firmware: String,
    pub dpi: Option<u32>,
}

pub fn parse_hi(resp: &[u8]) -> Option<HostIdentification> {
    let f = frames(resp);
    let line = f.first()?;
    let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
    if parts.len() < 3 {
        return None;
    }
    let dpi = match parts[2].parse::<u32>().ok()? {
        6 => Some(152),
        8 => Some(203),
        12 => Some(300),
        24 => Some(600),
        _ => None,
    };
    Some(HostIdentification { model: parts[0].to_string(), firmware: parts[1].to_string(), dpi })
}

/// Evaluated fields of `~HS` (spec 8.5 "Status ~HS").
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HostStatus {
    pub paper_out: bool,
    pub paused: bool,
    pub formats_in_buffer: u32,
    pub buffer_full: bool,
    pub head_too_cold: bool,
    pub head_too_hot: bool,
    pub head_open: bool,
    pub ribbon_out: bool,
    pub thermal_transfer_mode: bool,
    pub labels_remaining: u32,
}

pub fn parse_hs(resp: &[u8]) -> Option<HostStatus> {
    let f = frames(resp);
    if f.len() < 2 {
        return None;
    }
    let l1: Vec<&str> = f[0].split(',').map(|s| s.trim()).collect();
    let l2: Vec<&str> = f[1].split(',').map(|s| s.trim()).collect();
    if l1.len() < 12 || l2.len() < 9 {
        return None;
    }
    let flag = |v: &str| v == "1";
    let num = |v: &str| v.parse::<u32>().unwrap_or(0);
    Some(HostStatus {
        paper_out: flag(l1[1]),
        paused: flag(l1[2]),
        formats_in_buffer: num(l1[4]),
        buffer_full: flag(l1[5]),
        head_too_cold: flag(l1[10]),
        head_too_hot: flag(l1[11]),
        head_open: flag(l2[2]),
        ribbon_out: flag(l2[3]),
        thermal_transfer_mode: flag(l2[4]),
        labels_remaining: num(l2[8]),
    })
}

/// `^HH` lines `<value><whitespace><LABEL>` → LABEL → value.
pub fn parse_hh(resp: &[u8]) -> BTreeMap<String, String> {
    let text = String::from_utf8_lossy(resp).replace(['\u{2}', '\u{3}'], "\n");
    let mut out = BTreeMap::new();
    for line in text.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            continue;
        }
        // label = text after the last run of ≥ 2 spaces
        let Some(idx) = find_label_split(line) else { continue };
        let (value, label) = line.split_at(idx);
        let label = label.trim();
        let value = value.trim();
        if !label.is_empty() && !value.is_empty() {
            out.entry(label.to_string()).or_insert_with(|| value.to_string());
        }
    }
    out
}

fn find_label_split(line: &str) -> Option<usize> {
    let b = line.as_bytes();
    let mut i = b.len();
    while i > 1 {
        i -= 1;
        if b[i] == b' ' && b[i - 1] == b' ' {
            // move to the first non-space after this run
            let mut j = i;
            while j < b.len() && b[j] == b' ' {
                j += 1;
            }
            return (j < b.len()).then_some(j);
        }
    }
    None
}

/// Leading signed number of a `^HH` value ("+10.0", "4.0 IPS", "832 ").
pub fn leading_number(v: &str) -> Option<f64> {
    let s = v.trim();
    let end = s.char_indices().find(|(i, c)| !(c.is_ascii_digit() || *c == '.' || (*i == 0 && (*c == '+' || *c == '-')))).map(|(i, _)| i).unwrap_or(s.len());
    s[..end].parse::<f64>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc16_xmodem_check_value() {
        // standard check value of CRC-16/XMODEM for "123456789"
        assert_eq!(crc16_ccitt(b"123456789"), 0x31C3);
    }

    #[test]
    fn z64_round_trip_with_crc() {
        let data: Vec<u8> = (0..2000u32).map(|i| (i * 7 % 251) as u8).collect();
        let f = z64(&data);
        assert!(f.starts_with(":Z64:"));
        assert_eq!(f.len() - f.rfind(':').unwrap() - 1, 4);
        assert_eq!(decode_z64(&f).unwrap(), data);
        let broken = f.replacen('A', "B", 1);
        assert!(decode_z64(&broken).is_err() || decode_z64(&broken).unwrap() != data);
    }

    #[test]
    fn label_format_layout() {
        let mut bmp = MonoBitmap::new(400, 200, 203);
        bmp.set(0, 0, true);
        let z = label_format(&bmp, 3, 16, GraphicEncoding::Z64);
        assert!(z.starts_with("^XA\n^PW416\n^LL200\n^LH0,0\n^FO16,0^GFA,10000,10000,50,:Z64:"));
        assert!(z.ends_with("^FS\n^PQ3,0,1,Y\n^XZ\n"));
        let h = label_format(&bmp, 1, 0, GraphicEncoding::Hex);
        assert!(h.contains("^GFA,10000,10000,50,80000000"));
    }

    #[test]
    fn groups_consecutive_pages() {
        assert_eq!(group_sequence(&[0, 0, 0, 1, 0, 0]), vec![(0, 3), (1, 1), (0, 2)]);
        assert!(group_sequence(&[]).is_empty());
    }

    #[test]
    fn centered_offset() {
        assert_eq!(x_offset(832, 400, true), 216);
        assert_eq!(x_offset(832, 400, false), 0);
        assert_eq!(x_offset(400, 832, true), 0);
    }

    #[test]
    fn parses_hi() {
        let r = b"\x02ZD421-203dpi,V84.20.18Z,8,8192KB\x03\r\n";
        let hi = parse_hi(r).unwrap();
        assert_eq!(hi.model, "ZD421-203dpi");
        assert_eq!(hi.firmware, "V84.20.18Z");
        assert_eq!(hi.dpi, Some(203));
        assert_eq!(parse_hi(b"\x02GX430t,V61.17,12,4096KB\x03").unwrap().dpi, Some(300));
    }

    #[test]
    fn parses_hs() {
        let r = b"\x02030,1,0,0400,000,0,0,0,000,0,0,0\x03\r\n\x02001,0,1,0,1,2,6,0,00000005,1,000\x03\r\n\x021234,0\x03\r\n";
        let s = parse_hs(r).unwrap();
        assert!(s.paper_out);
        assert!(!s.paused);
        assert!(s.head_open);
        assert!(!s.ribbon_out);
        assert!(s.thermal_transfer_mode);
        assert_eq!(s.labels_remaining, 5);
        assert!(parse_hs(b"garbage").is_none());
    }

    #[test]
    fn parses_hh() {
        let r = b"\x02\r\n  +10.0               DARKNESS\r\n  4.0 IPS             PRINT SPEED\r\n  +000                TEAR OFF ADJUST\r\n  TEAR OFF            PRINT MODE\r\n  GAP/NOTCH           MEDIA TYPE\r\n  THERMAL-TRANS.      PRINT METHOD\r\n  832                 PRINT WIDTH\r\n  0400                LABEL LENGTH\r\n  +000                LABEL TOP\r\n  -005                LEFT POSITION\r\n\x03";
        let m = parse_hh(r);
        assert_eq!(m["DARKNESS"], "+10.0");
        assert_eq!(m["PRINT SPEED"], "4.0 IPS");
        assert_eq!(m["PRINT MODE"], "TEAR OFF");
        assert_eq!(m["PRINT METHOD"], "THERMAL-TRANS.");
        assert_eq!(leading_number(&m["PRINT WIDTH"]), Some(832.0));
        assert_eq!(leading_number(&m["LEFT POSITION"]), Some(-5.0));
        assert_eq!(leading_number(&m["PRINT SPEED"]), Some(4.0));
    }
}
