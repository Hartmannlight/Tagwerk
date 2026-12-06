// Calibration pattern (spec 10.6) and software calibration (PRN-02, spec 4 step 8) through the real renderer.
import { beforeAll, describe, expect, it } from "vitest";
import { calibrationDocument, validateDocument } from "@tagwerk/label-format";
import { getPixel } from "../src/bitmap.ts";
import type { RenderEngine } from "../src/engine.ts";
import { createNodeEngine } from "../src/node.ts";
import type { MonoBitmap } from "../src/types.ts";

let engine: RenderEngine;
beforeAll(async () => {
  engine = (await createNodeEngine({ load: async () => new Uint8Array() })).engine;
});

async function render(
  w: number,
  h: number,
  dpi: number,
  calibration?: { offsetXMm: number; offsetYMm: number },
  outputRotation?: 0 | 90 | 180 | 270,
): Promise<MonoBitmap> {
  const doc = calibrationDocument(w, h, {
    xMm: calibration?.offsetXMm ?? 0,
    yMm: calibration?.offsetYMm ?? 0,
  });
  const ctx = {
    size: {
      layoutWidthMm: w,
      layoutHeightMm: h,
      rotation: 0 as const,
      scale: 1,
      offsetMm: { x: 0, y: 0 },
      outputWidthMm: w,
      outputHeightMm: h,
    },
    dpi,
    locale: "de" as const,
    timeZone: "Europe/Berlin",
    builtins: {
      now: "2026-01-01T12:00:00.000Z",
      copy: { index: 1, count: 1 },
      record: { index: 1, count: 1 },
      job: { id: "CAL" },
      user: { name: "t" },
    },
    calibration,
    outputRotation,
  };
  await engine.preload(engine.requirements(doc, {}, ctx));
  return engine.renderMono(doc, {}, ctx).pages[0]!.bitmap;
}

/** x positions of black runs in a row (run centres). */
function runs(b: MonoBitmap, y: number): number[] {
  const out: number[] = [];
  let start = -1;
  for (let x = 0; x <= b.widthDots; x++) {
    const black = x < b.widthDots && getPixel(b, x, y) === 1;
    if (black && start < 0) start = x;
    if (!black && start >= 0) {
      out.push((start + x - 1) / 2);
      start = -1;
    }
  }
  return out;
}

describe("calibration pattern", () => {
  it("PRN-02 is a valid document for common roll sizes", () => {
    for (const [w, h] of [
      [50, 30],
      [50, 25],
      [100, 150],
      [57, 32],
    ] as const) {
      expect(validateDocument(calibrationDocument(w, h)).filter((d) => d.severity === "error")).toEqual([]);
    }
  });

  it("PRN-02 rulers: a tick every mm on the top edge at 203 dpi (±1 dot)", async () => {
    const b = await render(50, 30, 203);
    expect([b.widthDots, b.heightDots]).toEqual([400, 240]);
    // row 4 dots below the top edge: only the ≥ 1 mm ticks reach it → every mm a run
    const xs = runs(b, 4);
    const expected = Array.from({ length: 51 }, (_, k) => (k * 203) / 25.4).filter((x) => x < 400);
    for (const e of expected)
      expect(
        xs.some((x) => Math.abs(x - e) <= 1.5),
        `tick at ${e.toFixed(1)}`,
      ).toBe(true);
  });

  it("PRN-02 software offset shifts the print by round(offset·dpi/25.4) dots (± 1 dot)", async () => {
    const base = await render(50, 30, 203);
    const moved = await render(50, 30, 203, { offsetXMm: 1, offsetYMm: -0.5 });
    // the 20 mm tick on the bottom edge moves right by 8 dots; the 10 mm tick on the left edge moves up by 4 dots
    const y = base.heightDots - 4;
    const t20 = (20 * 203) / 25.4;
    const b20 = runs(base, y).find((x) => Math.abs(x - t20) <= 1.5)!;
    expect(runs(moved, y - 4).some((x) => Math.abs(x - (b20 + 8)) <= 1)).toBe(true);
  });

  it("PRN-02 output rotation 180 turns the pattern (top ruler ends up at the bottom)", async () => {
    const b0 = await render(50, 30, 203);
    const b180 = await render(50, 30, 203, undefined, 180);
    for (let y = 0; y < b0.heightDots; y += 7) {
      for (let x = 0; x < b0.widthDots; x += 5) {
        expect(getPixel(b180, b0.widthDots - 1 - x, b0.heightDots - 1 - y)).toBe(getPixel(b0, x, y));
      }
    }
  });
});
