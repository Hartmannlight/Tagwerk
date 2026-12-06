// 1-bit bitmap helpers (pure, no I/O).
import type { MonoBitmap } from "./types.ts";

export function createBitmap(widthDots: number, heightDots: number, dpi: number): MonoBitmap {
  const stride = Math.ceil(widthDots / 8);
  return { widthDots, heightDots, dpi, stride, data: new Uint8Array(stride * heightDots) };
}

export function getPixel(b: MonoBitmap, x: number, y: number): 0 | 1 {
  if (x < 0 || y < 0 || x >= b.widthDots || y >= b.heightDots) return 0;
  return ((b.data[y * b.stride + (x >> 3)]! >> (7 - (x & 7))) & 1) as 0 | 1;
}

export function setPixel(b: MonoBitmap, x: number, y: number) {
  b.data[y * b.stride + (x >> 3)]! |= 0x80 >> (x & 7);
}

/** Packs a luminance threshold of an RGBA buffer (R channel; content is gray) into a MonoBitmap. */
export function packRgba(rgba: Uint8Array, width: number, height: number, dpi: number, threshold = 128): MonoBitmap {
  const b = createBitmap(width, height, dpi);
  for (let y = 0; y < height; y++) {
    const row = y * b.stride;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const lum = (rgba[i]! * 299 + rgba[i + 1]! * 587 + rgba[i + 2]! * 114) / 1000;
      if (lum < threshold) b.data[row + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  }
  return b;
}

export function rotateBitmap(b: MonoBitmap, rotation: 0 | 90 | 180 | 270): MonoBitmap {
  if (rotation === 0) return b;
  const swap = rotation === 90 || rotation === 270;
  const out = createBitmap(swap ? b.heightDots : b.widthDots, swap ? b.widthDots : b.heightDots, b.dpi);
  const W = b.widthDots;
  const H = b.heightDots;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!getPixel(b, x, y)) continue;
      // clockwise rotation
      if (rotation === 90) setPixel(out, H - 1 - y, x);
      else if (rotation === 180) setPixel(out, W - 1 - x, H - 1 - y);
      else setPixel(out, y, W - 1 - x);
    }
  }
  return out;
}

/** Shift content by (dx, dy) dots; pixels shifted out are cut off (spec 4.3 step 8). */
export function shiftBitmap(b: MonoBitmap, dx: number, dy: number): MonoBitmap {
  if (dx === 0 && dy === 0) return b;
  const out = createBitmap(b.widthDots, b.heightDots, b.dpi);
  for (let y = 0; y < b.heightDots; y++) {
    const ty = y + dy;
    if (ty < 0 || ty >= b.heightDots) continue;
    for (let x = 0; x < b.widthDots; x++) {
      const tx = x + dx;
      if (tx < 0 || tx >= b.widthDots) continue;
      if (getPixel(b, x, y)) setPixel(out, tx, ty);
    }
  }
  return out;
}

/** Crop width to `maxWidth`; returns whether black pixels were cut. */
/** Keeps `maxWidth` columns starting at `offset` (centre-guided media: offset = (width − maxWidth) / 2). */
export function cropWidth(b: MonoBitmap, maxWidth: number, offset = 0): { bitmap: MonoBitmap; cutBlack: boolean } {
  if (b.widthDots <= maxWidth) return { bitmap: b, cutBlack: false };
  const out = createBitmap(maxWidth, b.heightDots, b.dpi);
  let cutBlack = false;
  for (let y = 0; y < b.heightDots; y++) {
    for (let x = 0; x < b.widthDots; x++) {
      if (!getPixel(b, x, y)) continue;
      if (x >= offset && x < offset + maxWidth) setPixel(out, x - offset, y);
      else cutBlack = true;
    }
  }
  return { bitmap: out, cutBlack };
}

export function countBlack(b: MonoBitmap): number {
  let n = 0;
  for (const v of b.data) {
    let x = v;
    while (x) {
      n += x & 1;
      x >>= 1;
    }
  }
  return n;
}

/** Clears padding bits right of the last pixel in every row (canonical form for hashing). */
export function normalizeBitmap(b: MonoBitmap): MonoBitmap {
  const rem = b.widthDots & 7;
  if (rem === 0) return b;
  const mask = (0xff << (8 - rem)) & 0xff;
  for (let y = 0; y < b.heightDots; y++) b.data[y * b.stride + b.stride - 1]! &= mask;
  return b;
}

export function bitmapToRgba(b: MonoBitmap): Uint8Array {
  const out = new Uint8Array(b.widthDots * b.heightDots * 4);
  for (let y = 0; y < b.heightDots; y++) {
    for (let x = 0; x < b.widthDots; x++) {
      const v = getPixel(b, x, y) ? 0 : 255;
      const i = (y * b.widthDots + x) * 4;
      out[i] = out[i + 1] = out[i + 2] = v;
      out[i + 3] = 255;
    }
  }
  return out;
}

export function bitmapsEqual(a: MonoBitmap, b: MonoBitmap): boolean {
  if (a.widthDots !== b.widthDots || a.heightDots !== b.heightDots) return false;
  for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) return false;
  return true;
}
