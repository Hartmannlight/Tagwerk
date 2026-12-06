// 1-bit grayscale PNG encode/decode (Node only: uses node:zlib). Artifacts are stored in this format (spec 4.9).
import { deflateSync, inflateSync } from "node:zlib";
import type { MonoBitmap } from "./types.ts";

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf: Uint8Array): number {
  let c = -1;
  for (const x of buf) c = CRC_TABLE[(c ^ x) & 255]! ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** PNG: 1 bit, grayscale; PNG 0 = black so bits are inverted relative to MonoBitmap (1 = black). pHYs carries the DPI. */
export function encodeMonoPng(b: MonoBitmap): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(b.widthDots, 0);
  ihdr.writeUInt32BE(b.heightDots, 4);
  ihdr[8] = 1;
  ihdr[9] = 0;
  const raw = Buffer.alloc((b.stride + 1) * b.heightDots);
  for (let y = 0; y < b.heightDots; y++) {
    const o = y * (b.stride + 1);
    for (let i = 0; i < b.stride; i++) raw[o + 1 + i] = ~b.data[y * b.stride + i]! & 255;
  }
  const phys = Buffer.alloc(9);
  const ppm = Math.round(b.dpi / 0.0254);
  phys.writeUInt32BE(ppm, 0);
  phys.writeUInt32BE(ppm, 4);
  phys[8] = 1;
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("pHYs", phys), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

export function decodeMonoPng(png: Uint8Array, dpi?: number): MonoBitmap {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error("not a PNG");
  let off = 8;
  let width = 0;
  let height = 0;
  let ppm = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 1 || data[9] !== 0) throw new Error("expected 1-bit grayscale PNG");
    } else if (type === "pHYs") ppm = data.readUInt32BE(0);
    else if (type === "IDAT") idat.push(data);
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = Math.ceil(width / 8);
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    if (raw[y * (stride + 1)] !== 0) throw new Error("unsupported PNG filter");
    for (let i = 0; i < stride; i++) out[y * stride + i] = ~raw[y * (stride + 1) + 1 + i]! & 255;
  }
  const b: MonoBitmap = { widthDots: width, heightDots: height, dpi: dpi ?? (ppm ? Math.round(ppm * 0.0254) : 203), stride, data: out };
  const rem = width & 7;
  if (rem) for (let y = 0; y < height; y++) out[y * stride + stride - 1]! &= (0xff << (8 - rem)) & 0xff;
  return b;
}

/** 8-bit gray PNG of a mono bitmap (for barcode decoders). */
export function encodeGray8Png(b: MonoBitmap, scale = 1): Buffer {
  const w = b.widthDots * scale;
  const h = b.heightDots * scale;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(x / scale);
      const sy = Math.floor(y / scale);
      const bit = (b.data[sy * b.stride + (sx >> 3)]! >> (7 - (sx & 7))) & 1;
      raw[y * (w + 1) + 1 + x] = bit ? 0 : 255;
    }
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
