// Shared golden runner (Node + browser).
import type { RenderEngine } from "../src/engine.ts";
import type { MonoBitmap } from "../src/types.ts";
import { previewSize } from "@tagwerk/label-format";
import type { GoldenCase } from "./cases.ts";

export const GOLDEN_DPIS = [203, 300] as const;
export const GOLDEN_NOW = "2026-01-01T12:00:00.000Z";

export async function renderCase(engine: RenderEngine, c: GoldenCase, dpi: number): Promise<{ bitmap: MonoBitmap; codes: string[] }> {
  const data = c.data ?? {};
  const ctx = {
    size: c.size ?? previewSize(c.doc),
    dpi,
    locale: "de" as const,
    timeZone: "Europe/Berlin",
    builtins: { now: GOLDEN_NOW, copy: { index: 1, count: 3 }, record: { index: 1, count: 1 }, job: { id: "GOLDEN01" }, user: { name: "Golden" } },
    calibration: c.calibration,
    outputRotation: c.outputRotation,
  };
  await engine.preload(engine.requirements(c.doc, data, ctx));
  const r = engine.renderMono(c.doc, data, ctx);
  return { bitmap: r.pages[0]!.bitmap, codes: r.diagnostics.map((d) => d.code) };
}

/** FNV-1a over dims + data – used for quick cross-environment comparison. */
export function bitmapHash(b: MonoBitmap): string {
  let h = 0x811c9dc5;
  const mix = (v: number) => {
    h ^= v;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  mix(b.widthDots & 255);
  mix(b.widthDots >> 8);
  mix(b.heightDots & 255);
  mix(b.heightDots >> 8);
  for (const v of b.data) mix(v);
  return h.toString(16).padStart(8, "0");
}
