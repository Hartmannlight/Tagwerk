// Labels wider than the print head (spec 8.2 mediaAlignment): centre-guided printers (NIIMBOT B1: 384 dots,
// 50 mm label = 400 dots) lose 8 dots on each side, left-aligned printers lose the right edge.
import { beforeAll, describe, expect, it } from "vitest";
import type { LabelDocument } from "@tagwerk/label-format";
import { getPixel } from "../src/bitmap.ts";
import type { RenderEngine } from "../src/engine.ts";
import { createNodeEngine } from "../src/node.ts";

let engine: RenderEngine;
beforeAll(async () => {
  engine = (await createNodeEngine({ load: async () => new Uint8Array() })).engine;
});

const doc = (x: number, w: number): LabelDocument => ({
  format: "tagwerk.label/1",
  meta: { name: "frame" },
  size: { mode: "fixed", widthMm: 50, heightMm: 30 },
  orientation: "any",
  fields: [],
  pages: [
    {
      id: "p1",
      root: {
        id: "root",
        type: "frame",
        layout: { mode: "absolute" },
        padding: 0,
        children: [{ id: "b", type: "shape", shape: "rect", fill: "black", box: { x, y: 10, width: w, height: 10 } }],
      },
    },
  ],
});

function render(d: LabelDocument, alignment: "left" | "center") {
  const ctx = {
    size: { layoutWidthMm: 50, layoutHeightMm: 30, rotation: 0 as const, scale: 1, offsetMm: { x: 0, y: 0 }, outputWidthMm: 50, outputHeightMm: 30 },
    dpi: 203,
    locale: "de" as const,
    timeZone: "Europe/Berlin",
    builtins: { now: "2026-01-01T12:00:00.000Z", copy: { index: 1, count: 1 }, record: { index: 1, count: 1 }, job: { id: "T" }, user: { name: "t" } },
    media: { widthMm: 50, lengthMm: 30, printWidthDots: 384, alignment },
  };
  return engine.renderMono(d, {}, ctx);
}

describe("printable area of narrower print heads", () => {
  it("PRN-01 centre alignment crops 8 dots on each side of a 400-dot label (B1)", async () => {
    // block from 1.5 mm to 48.5 mm (dots 12..388) lies inside the centred head (dots 8..392)
    const r = render(doc(1.5, 47), "center");
    const bm = r.pages[0]!.bitmap;
    expect(bm.widthDots).toBe(384);
    expect(r.diagnostics.filter((d) => d.code === "content_outside_printable_area")).toEqual([]);
    const y = 120;
    expect(getPixel(bm, 3, y)).toBe(0);
    expect(getPixel(bm, 5, y)).toBe(1); // dot 12 − 8 = 4
    expect(getPixel(bm, 379, y)).toBe(1); // dot 387 − 8
    expect(getPixel(bm, 381, y)).toBe(0);
  });

  it("PRN-01 left alignment keeps dots 0..383: the same block is cut on the right", async () => {
    const r = render(doc(1.5, 47), "left");
    expect(r.diagnostics.some((d) => d.code === "content_outside_printable_area")).toBe(true);
  });

  it("PRN-01 centre alignment reports content in the outer 1 mm as outside", async () => {
    const r = render(doc(0, 50), "center");
    expect(r.diagnostics.some((d) => d.code === "content_outside_printable_area")).toBe(true);
  });
});
