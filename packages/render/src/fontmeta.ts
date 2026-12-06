// Font metadata from an sfnt file (TTF/OTF, first face of a TTC) without CanvasKit: family, weight, style and
// PostScript name for the font registry (spec 4.7). Portable (browser + Node), used for uploads and Local Font Access.

export interface FontMeta {
  family: string;
  subfamily: string;
  weight: number;
  style: "normal" | "italic";
  postscriptName?: string;
  /** faces in the file (TTC > 1; the hub splits collections with `splitFontCollection`) */
  faces: number;
  format: "truetype" | "opentype";
}

export class FontFormatError extends Error {
  override name = "FontFormatError";
}

const u16 = (d: DataView, o: number) => d.getUint16(o);
const u32 = (d: DataView, o: number) => d.getUint32(o);

function tag(d: DataView, o: number) {
  return String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));
}

function utf16be(bytes: Uint8Array, off: number, len: number) {
  let s = "";
  for (let i = 0; i + 1 < len; i += 2) s += String.fromCharCode((bytes[off + i]! << 8) | bytes[off + i + 1]!);
  return s;
}

function macRoman(bytes: Uint8Array, off: number, len: number) {
  let s = "";
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[off + i]!); // ASCII subset is enough for names
  return s;
}

export function parseFontMeta(bytes: Uint8Array): FontMeta {
  if (bytes.length < 12) throw new FontFormatError("Datei zu klein für eine Schrift");
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let base = 0;
  let faces = 1;
  const head = tag(d, 0);
  if (head === "ttcf") {
    faces = u32(d, 8);
    if (faces < 1) throw new FontFormatError("Leere Schriftsammlung");
    base = u32(d, 12);
  } else if (head === "wOFF" || head === "wOF2") {
    throw new FontFormatError("WOFF/WOFF2 wird nicht unterstützt – bitte TTF oder OTF hochladen");
  }
  const sfVersion = u32(d, base);
  const format = tag(d, base) === "OTTO" ? "opentype" : "truetype";
  if (sfVersion !== 0x00010000 && tag(d, base) !== "OTTO" && tag(d, base) !== "true")
    throw new FontFormatError("Keine TrueType-/OpenType-Schrift");
  const numTables = u16(d, base + 4);
  const tables = new Map<string, { off: number; len: number }>();
  for (let i = 0; i < numTables; i++) {
    const r = base + 12 + i * 16;
    if (r + 16 > bytes.length) throw new FontFormatError("Tabellenverzeichnis beschädigt");
    tables.set(tag(d, r), { off: u32(d, r + 8), len: u32(d, r + 12) });
  }
  const name = tables.get("name");
  if (!name || name.off + name.len > bytes.length) throw new FontFormatError("Namenstabelle fehlt");
  const count = u16(d, name.off + 2);
  const strOff = name.off + u16(d, name.off + 4);
  // best record per name id: Windows Unicode en-US > Windows Unicode any > Mac Roman
  const best = new Map<number, { score: number; value: string }>();
  for (let i = 0; i < count; i++) {
    const r = name.off + 6 + i * 12;
    if (r + 12 > bytes.length) break;
    const platform = u16(d, r);
    const encoding = u16(d, r + 2);
    const lang = u16(d, r + 4);
    const id = u16(d, r + 6);
    const len = u16(d, r + 8);
    const off = strOff + u16(d, r + 10);
    if (![1, 2, 4, 6, 16, 17].includes(id) || off + len > bytes.length) continue;
    let score = 0;
    let value: string | null = null;
    if (platform === 3 && (encoding === 1 || encoding === 10)) {
      score = lang === 0x0409 ? 3 : 2;
      value = utf16be(bytes, off, len);
    } else if (platform === 0) {
      score = 2;
      value = utf16be(bytes, off, len);
    } else if (platform === 1 && encoding === 0) {
      score = 1;
      value = macRoman(bytes, off, len);
    }
    if (value === null) continue;
    const cur = best.get(id);
    if (!cur || score > cur.score) best.set(id, { score, value: value.trim() });
  }
  const family = best.get(16)?.value || best.get(1)?.value;
  if (!family) throw new FontFormatError("Schrift ohne Familiennamen");
  const subfamily = best.get(17)?.value || best.get(2)?.value || "Regular";
  let weight = 400;
  let italic = /italic|oblique/i.test(subfamily);
  const os2 = tables.get("OS/2");
  if (os2 && os2.off + 64 <= bytes.length) {
    const w = u16(d, os2.off + 4);
    if (w >= 1 && w <= 1000) weight = w < 100 ? w * 100 : w; // some old fonts use 1–9
    const fsSelection = u16(d, os2.off + 62);
    italic = italic || (fsSelection & 0x1) !== 0 || (fsSelection & 0x200) !== 0;
  } else if (/bold/i.test(subfamily)) weight = 700;
  return {
    family,
    subfamily,
    weight,
    style: italic ? "italic" : "normal",
    postscriptName: best.get(6)?.value || undefined,
    faces,
    format,
  };
}

/** TTC → standalone sfnt files, one per face (table directory and the tables it references copied, spec 4.7).
 * A plain TTF/OTF is returned unchanged as the only element. */
export function splitFontCollection(bytes: Uint8Array): Uint8Array[] {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12 || tag(d, 0) !== "ttcf") return [bytes];
  const n = u32(d, 8);
  if (n < 1 || 12 + n * 4 > bytes.length) throw new FontFormatError("Schriftsammlung beschädigt");
  const out: Uint8Array[] = [];
  for (let f = 0; f < n; f++) {
    const base = u32(d, 12 + f * 4);
    if (base + 12 > bytes.length) throw new FontFormatError("Schriftsammlung beschädigt");
    const numTables = u16(d, base + 4);
    const dirLen = 12 + numTables * 16;
    if (base + dirLen > bytes.length) throw new FontFormatError("Schriftsammlung beschädigt");
    const recs: { rec: number; off: number; len: number }[] = [];
    let size = dirLen;
    for (let i = 0; i < numTables; i++) {
      const r = base + 12 + i * 16;
      const off = u32(d, r + 8);
      const len = u32(d, r + 12);
      if (off + len > bytes.length) throw new FontFormatError("Schriftsammlung beschädigt");
      recs.push({ rec: r, off, len });
      size += (len + 3) & ~3;
    }
    const buf = new Uint8Array(size);
    const o = new DataView(buf.buffer);
    buf.set(bytes.subarray(base, base + 12), 0);
    let pos = dirLen;
    recs.forEach((t, i) => {
      buf.set(bytes.subarray(t.rec, t.rec + 16), 12 + i * 16);
      o.setUint32(12 + i * 16 + 8, pos);
      buf.set(bytes.subarray(t.off, t.off + t.len), pos);
      pos += (t.len + 3) & ~3;
    });
    out.push(buf);
  }
  return out;
}
