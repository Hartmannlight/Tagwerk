// Raster decoders and placement of foreign pages (spec 4.8, 9.9). Fixtures: test/fixtures/raster/make.sh (Ghostscript).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { countBlack, getPixel } from "../src/bitmap.ts";
import {
  decodePgm,
  decodePwgRaster,
  decodeUrf,
  placePage,
  RasterFormatError,
  sniffFormat,
  type GrayPage,
} from "../src/raster.ts";

const dir = join(import.meta.dirname, "fixtures", "raster");
const fx = (n: string) => new Uint8Array(readFileSync(join(dir, n)));
const reference = decodePgm(fx("page.pgm"), 203);

/** Share of differing pixels, counted only where the reference is solid black or white (Ghostscript halftones gray
 * differently per device and rounds line edges by up to one row, so the decoders are compared within 1 %). */
function mismatch(a: GrayPage, ref: GrayPage) {
  expect([a.width, a.height]).toEqual([ref.width, ref.height]);
  let n = 0;
  let solid = 0;
  for (let i = 0; i < a.gray.length; i++) {
    const r = ref.gray[i]!;
    if (r !== 0 && r !== 255) continue;
    solid++;
    if (a.gray[i]! < 128 !== r < 128) n++;
  }
  return n / solid;
}

describe("raster decoders", () => {
  it("IPP-03 reference page is 50 × 30 mm at 203 dpi", () => {
    expect([reference.width, reference.height]).toEqual([400, 240]);
  });

  it("IPP-03 PWG raster sgray 8 bit matches the reference rendering", () => {
    const pages = decodePwgRaster(fx("page-sgray8.pwg"));
    expect(pages.length).toBeGreaterThanOrEqual(1);
    expect(pages[0]!.dpi).toBe(203);
    expect(mismatch(pages[0]!, reference)).toBeLessThan(0.01);
  });

  it("IPP-03 PWG raster black 1 bit matches the reference rendering", () => {
    const p = decodePwgRaster(fx("page-black1.pwg"))[0]!;
    expect(mismatch(p, reference)).toBeLessThan(0.01);
    expect(p.gray[10 * 400 + 200]).toBe(0); // top frame line (rows 8..13)
  });

  it("IPP-03 Apple raster (URF) gray 8 bit matches the reference rendering", () => {
    const pages = decodeUrf(fx("page-gray8.urf"));
    expect(pages[0]!.dpi).toBe(203);
    expect(mismatch(pages[0]!, reference)).toBeLessThan(0.01);
  });

  it("IPP-03 truncated raster data is a format error", () => {
    const b = fx("page-sgray8.pwg");
    expect(() => decodePwgRaster(b.subarray(0, b.length - 20))).toThrow(RasterFormatError);
    expect(() => decodeUrf(fx("page-gray8.urf").subarray(0, 40))).toThrow(RasterFormatError);
  });

  it("IPP-03 sniffs the document format from its signature", () => {
    expect(sniffFormat(fx("page.pdf"))).toBe("application/pdf");
    expect(sniffFormat(fx("page-sgray8.pwg"))).toBe("image/pwg-raster");
    expect(sniffFormat(fx("page-gray8.urf"))).toBe("image/urf");
    expect(sniffFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffFormat(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe("placing a page on the label (spec 4.8)", () => {
  const target = { widthMm: 50, heightMm: 30, dpi: 203 };

  it("IPP-02 a page of the label size is placed 1:1", () => {
    const r = placePage(reference, target, { policy: "hold", dither: "threshold", rotate: "auto" });
    if ("mismatch" in r) throw new Error("unexpected mismatch");
    expect([r.bitmap.widthDots, r.bitmap.heightDots]).toEqual([400, 240]);
    expect(r.rotated).toBe(0);
    let diff = 0;
    for (let y = 0; y < 240; y++)
      for (let x = 0; x < 400; x++) if (getPixel(r.bitmap, x, y) !== (reference.gray[y * 400 + x]! < 128 ? 1 : 0)) diff++;
    expect(diff).toBe(0);
  });

  it("IPP-02 swapped dimensions are rotated by 90° automatically", () => {
    const r = placePage(reference, { widthMm: 30, heightMm: 50, dpi: 203 }, { policy: "hold", dither: "threshold", rotate: "auto" });
    if ("mismatch" in r) throw new Error("unexpected mismatch");
    expect(r.rotated).toBe(90);
    expect([r.bitmap.widthDots, r.bitmap.heightDots]).toEqual([240, 400]);
  });

  it("IPP-02 a different size holds with policy hold and is scaled with fit", () => {
    const a4ish: GrayPage = { width: 1680, height: 2376, dpi: 203, gray: new Uint8Array(1680 * 2376).fill(0) };
    const held = placePage(a4ish, target, { policy: "hold", dither: "auto", rotate: 0 });
    expect(held).toEqual({ mismatch: { sourceWidthMm: 210.2, sourceHeightMm: 297.3 } });
    const fit = placePage(a4ish, target, { policy: "fit", dither: "auto", rotate: 0 });
    if ("mismatch" in fit) throw new Error("unexpected mismatch");
    // black portrait page fitted into a landscape label: a centred black column, white left/right
    expect(getPixel(fit.bitmap, 200, 120)).toBe(1);
    expect(getPixel(fit.bitmap, 10, 120)).toBe(0);
    const fill = placePage(a4ish, target, { policy: "fill", dither: "auto", rotate: 0 });
    if ("mismatch" in fill) throw new Error("unexpected mismatch");
    expect(countBlack(fill.bitmap)).toBe(400 * 240);
  });

  it("IPP-02 images without a physical size are always fitted; auto dither picks atkinson for photos", () => {
    const grad: GrayPage = { width: 256, height: 100, dpi: null, gray: new Uint8Array(25600) };
    for (let i = 0; i < grad.gray.length; i++) grad.gray[i] = i % 256;
    const r = placePage(grad, target, { policy: "hold", dither: "auto", rotate: "auto" });
    if ("mismatch" in r) throw new Error("unexpected mismatch");
    expect(r.dither).toBe("atkinson");
  });
});
