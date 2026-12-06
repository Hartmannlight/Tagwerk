import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUNDLED_FONTS } from "@tagwerk/fonts-default";
import { FontFormatError, parseFontMeta, splitFontCollection } from "../src/index.ts";

const dir = dirname(createRequire(import.meta.url).resolve("@tagwerk/fonts-default/fonts/OFL-inter.txt"));

describe("font metadata (spec 4.7, DES-03)", () => {
  it.each(BUNDLED_FONTS)("DES-03 reads family, weight and style of $file", (f) => {
    const m = parseFontMeta(new Uint8Array(readFileSync(join(dir, f.file))));
    expect([m.family, m.weight, m.style]).toEqual([f.family, f.weight, f.style]);
    expect(m.faces).toBe(1);
    expect(m.postscriptName).toBeTruthy();
  });

  it("DES-03 rejects non-fonts and WOFF", () => {
    expect(() => parseFontMeta(new Uint8Array(100))).toThrow(FontFormatError);
    const woff = new Uint8Array(100);
    woff.set([0x77, 0x4f, 0x46, 0x46]);
    expect(() => parseFontMeta(woff)).toThrow(/WOFF/);
  });
});

describe("font collections (spec 4.7)", () => {
  it("DES-03 a TTC is split into standalone faces with their own metadata", () => {
    const a = new Uint8Array(readFileSync(join(dir, "Inter_400Regular.ttf")));
    const b = new Uint8Array(readFileSync(join(dir, "Inter_700Bold.ttf")));
    // build a 2-face collection: header + both fonts appended (offsets inside each table directory rebased)
    const rebase = (font: Uint8Array, at: number) => {
      const c = font.slice();
      const v = new DataView(c.buffer);
      const n = v.getUint16(4);
      for (let i = 0; i < n; i++) v.setUint32(12 + i * 16 + 8, v.getUint32(12 + i * 16 + 8) + at);
      return c;
    };
    const head = 20;
    const ttc = new Uint8Array(head + a.length + b.length);
    const v = new DataView(ttc.buffer);
    ttc.set([0x74, 0x74, 0x63, 0x66]);
    v.setUint32(4, 0x00010000);
    v.setUint32(8, 2);
    v.setUint32(12, head);
    v.setUint32(16, head + a.length);
    ttc.set(rebase(a, head), head);
    ttc.set(rebase(b, head + a.length), head + a.length);
    expect(parseFontMeta(ttc).faces).toBe(2);
    const faces = splitFontCollection(ttc);
    expect(faces.map((f) => parseFontMeta(f).weight)).toEqual([400, 700]);
    expect(faces.every((f) => parseFontMeta(f).faces === 1)).toBe(true);
    expect(splitFontCollection(a)).toEqual([a]);
  });
});
