// Foreign documents (spec 4.8, 9.9): PWG/Apple raster decoders, placement on the label, dithering.
// Pure (no I/O): PDF pages and PNG/JPEG are decoded elsewhere into GrayPage.
import { createBitmap } from "./bitmap.ts";
import { autoDither, ditherLuma } from "./dither.ts";
import type { MonoBitmap } from "./types.ts";

/** 8-bit gray, 0 = black, 255 = white. `dpi` null = no physical size (plain images). */
export interface GrayPage {
  width: number;
  height: number;
  dpi: number | null;
  gray: Uint8Array;
}

export class RasterFormatError extends Error {}

/** latin1 view of a byte range (the package also runs in the browser, without Node globals) */
function latin1(b: Uint8Array, start = 0, end = b.length) {
  let s = "";
  for (let i = start; i < Math.min(end, b.length); i++) s += String.fromCharCode(b[i]!);
  return s;
}

// ---------------------------------------------------------------------------------------------
// Shared line compression (PWG 5102.4 / URF): repeat byte, then runs

function decodeLines(
  buf: Uint8Array,
  pos: number,
  width: number,
  height: number,
  bytesPerPixel: number,
  bitsPerPixel: number,
  fill: number,
  sink: (y: number, line: Uint8Array) => void,
): number {
  const lineBytes = bitsPerPixel < 8 ? Math.ceil((width * bitsPerPixel) / 8) : width * bytesPerPixel;
  const unit = bitsPerPixel < 8 ? 1 : bytesPerPixel;
  const line = new Uint8Array(lineBytes);
  let y = 0;
  while (y < height) {
    if (pos >= buf.length) throw new RasterFormatError("raster data truncated");
    const repeat = buf[pos++]! + 1;
    let o = 0;
    while (o < lineBytes) {
      if (pos >= buf.length) throw new RasterFormatError("raster data truncated");
      const n = buf[pos++]!;
      if (n === 128) {
        line.fill(fill, o);
        o = lineBytes;
      } else if (n < 128) {
        const count = (n + 1) * unit;
        if (pos + unit > buf.length) throw new RasterFormatError("raster data truncated");
        for (let k = 0; k < count && o < lineBytes; k += unit, o += unit)
          for (let b = 0; b < unit; b++) line[o + b] = buf[pos + b]!;
        pos += unit;
      } else {
        const count = (257 - n) * unit;
        if (pos + count > buf.length) throw new RasterFormatError("raster data truncated");
        line.set(buf.subarray(pos, pos + Math.min(count, lineBytes - o)), o);
        o += count;
        pos += count;
      }
    }
    for (let r = 0; r < repeat && y < height; r++) sink(y++, line);
  }
  return pos;
}

function toGray(line: Uint8Array, width: number, bpp: number, space: "gray" | "black" | "rgb" | "cmyk", out: Uint8Array, off: number) {
  if (space === "black" && bpp === 1) {
    for (let x = 0; x < width; x++) out[off + x] = (line[x >> 3]! >> (7 - (x & 7))) & 1 ? 0 : 255;
  } else if (space === "black" && bpp === 8) {
    for (let x = 0; x < width; x++) out[off + x] = 255 - line[x]!;
  } else if (space === "gray" && bpp === 8) {
    out.set(line.subarray(0, width), off);
  } else if (space === "gray" && bpp === 16) {
    for (let x = 0; x < width; x++) out[off + x] = line[x * 2]!;
  } else if (space === "rgb" && bpp === 24) {
    for (let x = 0; x < width; x++)
      out[off + x] = Math.round(0.299 * line[x * 3]! + 0.587 * line[x * 3 + 1]! + 0.114 * line[x * 3 + 2]!);
  } else if (space === "cmyk" && bpp === 32) {
    for (let x = 0; x < width; x++) {
      const k = line[x * 4 + 3]!;
      const avg = (line[x * 4]! + line[x * 4 + 1]! + line[x * 4 + 2]!) / 3;
      out[off + x] = Math.max(0, 255 - Math.min(255, avg + k));
    }
  } else throw new RasterFormatError(`unsupported pixel format ${space}/${bpp}`);
}

// ---------------------------------------------------------------------------------------------
// PWG raster (PWG 5102.4)

const PWG_HEADER = 1796;

export function isPwgRaster(b: Uint8Array) {
  return b.length >= 4 && b[0] === 0x52 && b[1] === 0x61 && b[2] === 0x53 && b[3] === 0x32; // "RaS2"
}

export function decodePwgRaster(b: Uint8Array, maxPages = Infinity): GrayPage[] {
  if (!isPwgRaster(b)) throw new RasterFormatError("no PWG sync word");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const pages: GrayPage[] = [];
  let pos = 4;
  while (pos < b.length && pages.length < maxPages) {
    if (pos + PWG_HEADER > b.length) throw new RasterFormatError("PWG page header truncated");
    const h = (o: number) => dv.getUint32(pos + o, false);
    const dpi = h(276);
    const width = h(372);
    const height = h(376);
    const bitsPerColor = h(384);
    const bpp = h(388);
    const colorSpace = h(400);
    const space = colorSpace === 3 ? "black" : colorSpace === 18 || colorSpace === 0 ? "gray" : colorSpace === 19 || colorSpace === 1 ? "rgb" : colorSpace === 6 ? "cmyk" : null;
    if (!space) throw new RasterFormatError(`PWG color space ${colorSpace} not supported`);
    if (!width || !height || width > 20000 || height > 100000) throw new RasterFormatError("PWG page size invalid");
    void bitsPerColor;
    pos += PWG_HEADER;
    const gray = new Uint8Array(width * height);
    // fill = white: 0x00 for black (K), 0xFF otherwise
    const fill = space === "black" || space === "cmyk" ? 0x00 : 0xff;
    pos = decodeLines(b, pos, width, height, Math.max(1, bpp >> 3), bpp, fill, (y, line) =>
      toGray(line, width, bpp, space, gray, y * width),
    );
    pages.push({ width, height, dpi: dpi || null, gray });
  }
  return pages;
}

// ---------------------------------------------------------------------------------------------
// Apple raster / URF

export function isUrf(b: Uint8Array) {
  return b.length >= 8 && latin1(b, 0, 8) === "UNIRAST\0";
}

export function decodeUrf(b: Uint8Array, maxPages = Infinity): GrayPage[] {
  if (!isUrf(b)) throw new RasterFormatError("no UNIRAST header");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const count = dv.getUint32(8, false);
  const pages: GrayPage[] = [];
  let pos = 12;
  while (pos < b.length && pages.length < Math.min(count || Infinity, maxPages)) {
    if (pos + 32 > b.length) throw new RasterFormatError("URF page header truncated");
    const bpp = b[pos]!;
    const cs = b[pos + 1]!;
    const width = dv.getUint32(pos + 12, false);
    const height = dv.getUint32(pos + 16, false);
    const dpi = dv.getUint32(pos + 20, false);
    pos += 32;
    // colour spaces: 0 sGray, 1 sRGB, 2 CIELab, 3 AdobeRGB, 4 Gray, 5 RGB, 6 CMYK
    const space = cs === 0 || cs === 4 ? "gray" : cs === 6 ? "cmyk" : "rgb";
    if (!width || !height || width > 20000 || height > 100000) throw new RasterFormatError("URF page size invalid");
    const gray = new Uint8Array(width * height);
    pos = decodeLines(b, pos, width, height, bpp >> 3, bpp, space === "cmyk" ? 0x00 : 0xff, (y, line) =>
      toGray(line, width, bpp, space, gray, y * width),
    );
    pages.push({ width, height, dpi: dpi || null, gray });
  }
  return pages;
}

/** Netpbm P5 (8-bit) as written by `pdftoppm -gray`. */
export function decodePgm(b: Uint8Array, dpi: number): GrayPage {
  let pos = 0;
  const token = () => {
    for (;;) {
      while (pos < b.length && /\s/.test(String.fromCharCode(b[pos]!))) pos++;
      if (b[pos] === 0x23) while (pos < b.length && b[pos] !== 0x0a) pos++;
      else break;
    }
    const s = pos;
    while (pos < b.length && !/\s/.test(String.fromCharCode(b[pos]!))) pos++;
    return latin1(b, s, pos);
  };
  if (token() !== "P5") throw new RasterFormatError("not a P5 PGM");
  const width = Number(token());
  const height = Number(token());
  const max = Number(token());
  pos++;
  if (max !== 255) throw new RasterFormatError("PGM maxval must be 255");
  return { width, height, dpi, gray: b.slice(pos, pos + width * height) };
}

// ---------------------------------------------------------------------------------------------
// Placement on the label (spec 4.8): rotation, policy, scaling

export type RasterPolicy = "fit" | "fill" | "hold" | "ignore";
export type RasterDither = "auto" | "threshold" | "floyd-steinberg" | "atkinson";

export interface RasterTarget {
  widthMm: number;
  heightMm: number;
  dpi: number;
}
export interface RasterOptions {
  policy: RasterPolicy;
  dither: RasterDither;
  /** auto: rotate 90° when the page orientation differs from the label; a number forces it (IPP orientation-requested) */
  rotate: "auto" | 0 | 90 | 180 | 270;
}

const TOLERANCE_MM = 1;

export function rotateGray(p: GrayPage, rot: 0 | 90 | 180 | 270): GrayPage {
  if (rot === 0) return p;
  const swap = rot !== 180;
  const w = swap ? p.height : p.width;
  const h = swap ? p.width : p.height;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < p.height; y++)
    for (let x = 0; x < p.width; x++) {
      const v = p.gray[y * p.width + x]!;
      // clockwise rotation
      const [nx, ny] = rot === 90 ? [p.height - 1 - y, x] : rot === 180 ? [p.width - 1 - x, p.height - 1 - y] : [y, p.width - 1 - x];
      out[ny * w + nx] = v;
    }
  return { width: w, height: h, dpi: p.dpi, gray: out };
}

/** Area-averaging resample of `src` (sub-rectangle sx,sy,sw,sh in source pixels) to dw×dh. */
function resample(src: GrayPage, sx: number, sy: number, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const out = new Float32Array(dw * dh);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = sy + y * fy;
    const y1 = y0 + fy;
    for (let x = 0; x < dw; x++) {
      const x0 = sx + x * fx;
      const x1 = x0 + fx;
      let sum = 0;
      let wsum = 0;
      for (let yy = Math.floor(y0); yy < Math.ceil(y1); yy++) {
        if (yy < 0 || yy >= src.height) continue;
        const wy = Math.min(y1, yy + 1) - Math.max(y0, yy);
        for (let xx = Math.floor(x0); xx < Math.ceil(x1); xx++) {
          if (xx < 0 || xx >= src.width) continue;
          const w = wy * (Math.min(x1, xx + 1) - Math.max(x0, xx));
          sum += src.gray[yy * src.width + xx]! * w;
          wsum += w;
        }
      }
      // outside the source = white paper
      const area = fx * fy;
      out[y * dw + x] = wsum > 0 ? (sum + 255 * Math.max(0, area - wsum)) / area : 255;
    }
  }
  return out;
}

export interface PlacedPage {
  bitmap: MonoBitmap;
  rotated: 0 | 90 | 180 | 270;
  dither: "threshold" | "floyd-steinberg" | "atkinson";
}
export type PlaceResult = PlacedPage | { mismatch: { sourceWidthMm: number; sourceHeightMm: number } };

/** Places one page on a label of `target` size and dithers it (1 = black). */
export function placePage(page: GrayPage, target: RasterTarget, opts: RasterOptions): PlaceResult {
  const tw = Math.round((target.widthMm * target.dpi) / 25.4);
  const th = Math.round((target.heightMm * target.dpi) / 25.4);
  let rot: 0 | 90 | 180 | 270 = 0;
  if (opts.rotate === "auto") {
    const pageLandscape = page.width > page.height;
    const labelLandscape = target.widthMm > target.heightMm;
    if (page.width !== page.height && target.widthMm !== target.heightMm && pageLandscape !== labelLandscape) rot = 90;
  } else rot = opts.rotate;
  const p = rotateGray(page, rot);
  // physical size; plain images have none and are always scaled (D-146)
  const sizeMm = p.dpi ? { w: (p.width * 25.4) / p.dpi, h: (p.height * 25.4) / p.dpi } : null;
  const matches = sizeMm && Math.abs(sizeMm.w - target.widthMm) <= TOLERANCE_MM && Math.abs(sizeMm.h - target.heightMm) <= TOLERANCE_MM;
  let policy = opts.policy;
  if (!sizeMm && (policy === "hold" || policy === "ignore")) policy = "fit";
  if (!matches && policy === "hold") return { mismatch: { sourceWidthMm: round1(sizeMm!.w), sourceHeightMm: round1(sizeMm!.h) } };

  let luma: Float32Array;
  if (matches) {
    // same size within tolerance: stretch the page onto the label exactly
    luma = resample(p, 0, 0, p.width, p.height, tw, th);
  } else if (policy === "ignore") {
    // 1:1 at the printer resolution, top-left, cropped
    const s = p.dpi! / target.dpi;
    luma = resample(p, 0, 0, tw * s, th * s, tw, th);
  } else {
    const scale = policy === "fit" ? Math.min(tw / p.width, th / p.height) : Math.max(tw / p.width, th / p.height);
    // source rectangle mapped onto the whole label, centred
    const sw = tw / scale;
    const sh = th / scale;
    luma = resample(p, (p.width - sw) / 2, (p.height - sh) / 2, sw, sh, tw, th);
  }
  const mode = opts.dither === "auto" ? autoDither(luma) : opts.dither;
  const bits = ditherLuma(luma, tw, th, { dither: mode, threshold: 128, brightness: 0, contrast: 0, invert: false });
  const bm = createBitmap(tw, th, target.dpi);
  for (let y = 0; y < th; y++)
    for (let x = 0; x < tw; x++) if (bits[y * tw + x]) bm.data[y * bm.stride + (x >> 3)]! |= 0x80 >> (x & 7);
  return { bitmap: bm, rotated: rot, dither: mode };
}

function round1(v: number) {
  return Math.round(v * 10) / 10;
}

/** Sniffs the document format (spec 9.3 `application/octet-stream` = auto). */
export function sniffFormat(b: Uint8Array): "application/pdf" | "image/pwg-raster" | "image/urf" | "image/png" | "image/jpeg" | "image/webp" | null {
  const s = latin1(b, 0, 16);
  if (s.startsWith("%PDF-")) return "application/pdf";
  if (isPwgRaster(b)) return "image/pwg-raster";
  if (isUrf(b)) return "image/urf";
  if (s.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (s.startsWith("RIFF") && s.slice(8, 12) === "WEBP") return "image/webp";
  return null;
}
