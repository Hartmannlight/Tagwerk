// Size resolution (spec 3.8, normative).
import type { LabelDocument, ResolvedSize } from "./types.ts";

export type MismatchPolicy = "hold" | "fit" | "fill" | "ignore";

export interface MediaInfo {
  /** across the print head */
  widthMm: number;
  /** feed direction; null = endless */
  lengthMm: number | null;
}

export type SizeResolution =
  | { ok: true; size: ResolvedSize }
  | { ok: false; reason: "media_mismatch"; details: { labelWidthMm: number; labelHeightMm: number; mediaWidthMm: number; mediaLengthMm: number | null } };

export const SIZE_TOLERANCE_MM = 0.5;

const near = (a: number, b: number, tol = SIZE_TOLERANCE_MM) => Math.abs(a - b) <= tol;

export function designSize(doc: LabelDocument): { widthMm: number; heightMm: number } {
  return doc.size.mode === "fixed"
    ? { widthMm: doc.size.widthMm, heightMm: doc.size.heightMm }
    : { widthMm: doc.size.designWidthMm, heightMm: doc.size.designHeightMm };
}

/** Preview without printer: design size, no rotation, no scaling. */
export function previewSize(doc: LabelDocument): ResolvedSize {
  const { widthMm, heightMm } = designSize(doc);
  return identity(widthMm, heightMm);
}

function identity(w: number, h: number): ResolvedSize {
  return { layoutWidthMm: w, layoutHeightMm: h, rotation: 0, scale: 1, offsetMm: { x: 0, y: 0 }, outputWidthMm: w, outputHeightMm: h };
}

/**
 * Fit (w,h) layout into the output (W,H), uniform scaling, centered; rotation 0 or 90 depending on what yields the larger scale.
 * fill: scaled so (W,H) is covered, centered crop; rotation chosen so the crop is smallest.
 */
function scaled(w: number, h: number, W: number, H: number, mode: "fit" | "fill"): ResolvedSize {
  const s0 = mode === "fit" ? Math.min(W / w, H / h) : Math.max(W / w, H / h);
  const s90 = mode === "fit" ? Math.min(W / h, H / w) : Math.max(W / h, H / w);
  const rot90 = mode === "fit" ? s90 > s0 + 1e-9 : s90 < s0 - 1e-9;
  const s = rot90 ? s90 : s0;
  const ow = (rot90 ? h : w) * s;
  const oh = (rot90 ? w : h) * s;
  return {
    layoutWidthMm: w,
    layoutHeightMm: h,
    rotation: rot90 ? 90 : 0,
    scale: s,
    offsetMm: { x: round3((W - ow) / 2), y: round3((H - oh) / 2) },
    outputWidthMm: W,
    outputHeightMm: H,
  };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function resolveSize(doc: LabelDocument, media: MediaInfo, policy: MismatchPolicy): SizeResolution {
  const W = media.widthMm;
  const endless = media.lengthMm === null;

  if (doc.size.mode === "fixed") {
    const { widthMm: w, heightMm: h } = doc.size;
    const H = endless ? h : (media.lengthMm as number);
    if (near(w, W) && near(h, H)) return { ok: true, size: { ...identity(w, h), outputWidthMm: W, outputHeightMm: H } };
    const H90 = endless ? w : H;
    if (near(w, H90) && near(h, W)) {
      return { ok: true, size: { ...identity(w, h), rotation: 90, outputWidthMm: W, outputHeightMm: H90 } };
    }
    return conflict(w, h, W, endless ? h : (media.lengthMm as number), media, policy);
  }

  // flexible
  const s = doc.size;
  let targetW = W;
  let targetH = endless ? s.designHeightMm : (media.lengthMm as number);
  let rotation: 0 | 90 = 0;
  let layoutW = targetW;
  let layoutH = targetH;
  if (!endless && ((doc.orientation === "landscape" && W < targetH) || (doc.orientation === "portrait" && W > targetH))) {
    layoutW = targetH;
    layoutH = targetW;
    rotation = 90;
  }
  if (endless && s.autoLength) {
    // Layout height follows the content, clamped by the renderer.
    return {
      ok: true,
      size: {
        layoutWidthMm: layoutW,
        layoutHeightMm: s.autoLength.minMm,
        rotation: 0,
        scale: 1,
        offsetMm: { x: 0, y: 0 },
        outputWidthMm: W,
        outputHeightMm: s.autoLength.minMm,
        autoLength: { minMm: s.autoLength.minMm, maxMm: s.autoLength.maxMm },
      },
    };
  }
  const inRange = (v: number, min?: number, max?: number) => (min === undefined || v >= min - SIZE_TOLERANCE_MM) && (max === undefined || v <= max + SIZE_TOLERANCE_MM);
  if (inRange(layoutW, s.minWidthMm, s.maxWidthMm) && inRange(layoutH, s.minHeightMm, s.maxHeightMm)) {
    const outW = rotation === 90 ? layoutH : layoutW;
    const outH = rotation === 90 ? layoutW : layoutH;
    return { ok: true, size: { ...identity(layoutW, layoutH), rotation, outputWidthMm: outW, outputHeightMm: outH } };
  }
  // Conflict: "fit" scales to the nearest allowed size.
  const clamp = (v: number, min?: number, max?: number) => Math.min(max ?? Infinity, Math.max(min ?? 0, v));
  const cw = clamp(layoutW, s.minWidthMm, s.maxWidthMm);
  const ch = clamp(layoutH, s.minHeightMm, s.maxHeightMm);
  void targetW;
  void targetH;
  return conflict(cw, ch, W, endless ? ch : (media.lengthMm as number), media, policy);
}

function conflict(w: number, h: number, W: number, H: number, media: MediaInfo, policy: MismatchPolicy): SizeResolution {
  switch (policy) {
    case "hold":
      return { ok: false, reason: "media_mismatch", details: { labelWidthMm: w, labelHeightMm: h, mediaWidthMm: media.widthMm, mediaLengthMm: media.lengthMm } };
    case "fit":
      return { ok: true, size: scaled(w, h, W, H, "fit") };
    case "fill":
      return { ok: true, size: scaled(w, h, W, H, "fill") };
    case "ignore":
      return { ok: true, size: { ...identity(w, h), outputWidthMm: W, outputHeightMm: H } };
  }
}
