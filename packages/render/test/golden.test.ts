// Golden images (spec 13.1, M0 acceptance): bit-exact at 203 and 300 dpi; barcodes decodable with zxing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { readBarcodes } from "zxing-wasm/reader";
import { CASES } from "../golden/cases.ts";
import { TEST_IMAGES } from "../golden/images.ts";
import { GOLDEN_DPIS, renderCase } from "../golden/run.ts";
import { bitmapsEqual } from "../src/bitmap.ts";
import type { RenderEngine } from "../src/engine.ts";
import { createNodeEngine, decodeMonoPng, encodeGray8Png, encodeMonoPng } from "../src/node.ts";

const here = dirname(fileURLToPath(import.meta.url));
const EXPECTED = join(here, "..", "golden", "expected");
const ACTUAL = join(here, "..", "golden", "actual");
const UPDATE = process.env.GOLDEN_UPDATE === "1";

let engine: RenderEngine;
beforeAll(async () => {
  const assets = { load: async (id: string) => TEST_IMAGES[id.replace("img:", "") as "gradient"]() };
  engine = (await createNodeEngine(assets)).engine;
});

describe("golden images (R-01)", () => {
  it("has at least 60 golden documents", () => expect(CASES.length).toBeGreaterThanOrEqual(60));
  for (const c of CASES) {
    for (const dpi of GOLDEN_DPIS) {
      it(`${c.name} @ ${dpi} dpi`, async () => {
        const { bitmap, codes } = await renderCase(engine, c, dpi);
        for (const code of c.expectCodes ?? []) expect(codes, `diagnostics of ${c.name}`).toContain(code);
        const file = join(EXPECTED, `${c.name}@${dpi}.png`);
        if (UPDATE || !existsSync(file)) {
          if (!UPDATE) throw new Error(`missing golden ${file} – run pnpm golden:update`);
          mkdirSync(EXPECTED, { recursive: true });
          writeFileSync(file, encodeMonoPng(bitmap));
          return;
        }
        const expected = decodeMonoPng(readFileSync(file), dpi);
        const same = bitmapsEqual(expected, bitmap);
        if (!same) {
          mkdirSync(ACTUAL, { recursive: true });
          writeFileSync(join(ACTUAL, `${c.name}@${dpi}.png`), encodeMonoPng(bitmap));
        }
        expect(same, `${c.name}@${dpi} differs from golden (see golden/actual)`).toBe(true);
      });
    }
  }
});

describe("barcode readability (zxing)", () => {
  for (const c of CASES.filter((x) => x.decode)) {
    it(`${c.name} decodes`, async () => {
      const { bitmap } = await renderCase(engine, c, 300);
      const png = encodeGray8Png(bitmap);
      const results = await readBarcodes(new Uint8Array(png), { tryHarder: true, formats: [c.decode!.format as never], maxNumberOfSymbols: 1 });
      expect(results.map((r) => r.text)).toContain(c.decode!.text);
    });
  }
});
