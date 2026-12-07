// Cut lines (D-170, spec 3 LineNode.role): dashed by default and marked in the layout.
import { beforeAll, describe, expect, it } from "vitest";
import type { LabelDocument } from "@tagwerk/label-format";
import { getPixel } from "../src/bitmap.ts";
import type { RenderEngine } from "../src/engine.ts";
import { createNodeEngine } from "../src/node.ts";

let engine: RenderEngine;
beforeAll(async () => {
  engine = (await createNodeEngine({ load: async () => new Uint8Array() })).engine;
});

const doc = (role?: "cut"): LabelDocument => ({
  format: "tagwerk.label/1",
  meta: { name: "cut" },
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
        children: [
          { id: "cut", type: "line", direction: "vertical", widthMm: 0.3, ...(role ? { role } : {}), box: { x: 24, y: 0, width: 2, height: 30 } },
        ],
      },
    },
  ],
});

function render(d: LabelDocument) {
  const ctx = {
    size: { layoutWidthMm: 50, layoutHeightMm: 30, rotation: 0 as const, scale: 1, offsetMm: { x: 0, y: 0 }, outputWidthMm: 50, outputHeightMm: 30 },
    dpi: 203,
    locale: "de" as const,
    timeZone: "Europe/Berlin",
    builtins: { now: "2026-01-01T12:00:00.000Z", copy: { index: 1, count: 1 }, record: { index: 1, count: 1 }, job: { id: "T" }, user: { name: "t" } },
  };
  return engine.renderMono(d, {}, ctx);
}

const column = (r: ReturnType<typeof render>) => {
  const bm = r.pages[0]!.bitmap;
  const x = Math.round((25 * 203) / 25.4);
  return Array.from({ length: bm.heightDots }, (_, y) => getPixel(bm, x, y));
};

describe("cut lines (D-170)", () => {
  it("CUT-01 a line with role cut is dashed without its own dash; a plain line is solid", () => {
    const solid = column(render(doc()));
    expect(solid.every((p) => p === 1)).toBe(true);
    const cut = column(render(doc("cut")));
    const black = cut.filter((p) => p === 1).length;
    // 1.2 mm on / 0.8 mm off → about 60 % black
    expect(black / cut.length).toBeGreaterThan(0.5);
    expect(black / cut.length).toBeLessThan(0.7);
  });

  it("CUT-01 the layout marks cut lines with their position", () => {
    const r = render(doc("cut"));
    const e = r.layout.nodes.find((n) => n.nodeId === "cut")!;
    expect(e.role).toBe("cut");
    expect(e.xMm).toBeCloseTo(24, 1);
    expect(render(doc()).layout.nodes.find((n) => n.nodeId === "cut")!.role).toBeUndefined();
  });
});
