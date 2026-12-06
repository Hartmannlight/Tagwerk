// Image tone adjustments and dithering (spec 4.6). Deterministic, row-wise left→right, no serpentine.
import type { DitherMode } from "@tagwerk/label-format";

export interface ToneOptions {
  dither: DitherMode;
  threshold: number;
  brightness: number;
  contrast: number;
  invert: boolean;
}

/** Composes RGBA over white and converts to luminance (0.299R + 0.587G + 0.114B). */
export function rgbaToLuma(rgba: Uint8Array, unpremultiplied = true): Float32Array {
  const n = rgba.length / 4;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3]! / 255;
    let r = rgba[i * 4]!;
    let g = rgba[i * 4 + 1]!;
    let b = rgba[i * 4 + 2]!;
    if (unpremultiplied) {
      r = r * a + 255 * (1 - a);
      g = g * a + 255 * (1 - a);
      b = b * a + 255 * (1 - a);
    } else {
      r = r + 255 * (1 - a);
      g = g + 255 * (1 - a);
      b = b + 255 * (1 - a);
    }
    out[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  return out;
}

const BAYER8 = (() => {
  const m = [
    [0, 32, 8, 40, 2, 34, 10, 42],
    [48, 16, 56, 24, 50, 18, 58, 26],
    [12, 44, 4, 36, 14, 46, 6, 38],
    [60, 28, 52, 20, 62, 30, 54, 22],
    [3, 35, 11, 43, 1, 33, 9, 41],
    [51, 19, 59, 27, 49, 17, 57, 25],
    [15, 47, 7, 39, 13, 45, 5, 37],
    [63, 31, 55, 23, 61, 29, 53, 21],
  ];
  return m.map((r) => r.map((v) => ((v + 0.5) / 64) * 255));
})();

/** Returns 1 = black per pixel. */
export function ditherLuma(luma: Float32Array, width: number, height: number, o: ToneOptions): Uint8Array {
  const v = new Float32Array(luma.length);
  const c = 1 + o.contrast / 100;
  for (let i = 0; i < luma.length; i++) {
    v[i] = Math.min(255, Math.max(0, (luma[i]! - 128) * c + 128 + o.brightness * 1.28));
  }
  const out = new Uint8Array(luma.length);
  const thr = o.threshold;
  switch (o.dither) {
    case "threshold":
      for (let i = 0; i < v.length; i++) out[i] = v[i]! < thr ? 1 : 0;
      break;
    case "ordered":
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          out[i] = v[i]! < BAYER8[y & 7]![x & 7]! ? 1 : 0;
        }
      break;
    case "floyd-steinberg":
    case "atkinson": {
      const fs = o.dither === "floyd-steinberg";
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          const old = v[i]!;
          const nw = old < 128 ? 0 : 255;
          out[i] = nw === 0 ? 1 : 0;
          const err = old - nw;
          const add = (dx: number, dy: number, f: number) => {
            const xx = x + dx;
            const yy = y + dy;
            if (xx < 0 || xx >= width || yy >= height) return;
            v[yy * width + xx]! += err * f;
          };
          if (fs) {
            add(1, 0, 7 / 16);
            add(-1, 1, 3 / 16);
            add(0, 1, 5 / 16);
            add(1, 1, 1 / 16);
          } else {
            const f = 1 / 8;
            add(1, 0, f);
            add(2, 0, f);
            add(-1, 1, f);
            add(0, 1, f);
            add(1, 1, f);
            add(0, 2, f);
          }
        }
      }
      break;
    }
  }
  if (o.invert) for (let i = 0; i < out.length; i++) out[i] = out[i] ? 0 : 1;
  return out;
}

/** dither "auto" for foreign documents (spec 4.8): share of mid-tones > 15 % ⇒ atkinson, else threshold 128. */
export function autoDither(luma: Float32Array): "atkinson" | "threshold" {
  let mid = 0;
  for (const v of luma) if (v >= 32 && v <= 223) mid++;
  return mid / Math.max(1, luma.length) > 0.15 ? "atkinson" : "threshold";
}
