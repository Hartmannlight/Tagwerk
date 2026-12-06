// Node.js entry: loads CanvasKit + Yoga and the bundled fonts from disk. (Not used in the browser.)
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import * as yoga from "yoga-layout";
import type { CanvasKit } from "canvaskit-wasm";
import { RenderEngine } from "./engine.ts";
import type { AssetProvider, FontProvider, FontRegistryEntry } from "./types.ts";

const require = createRequire(import.meta.url);

let ckPromise: Promise<CanvasKit> | null = null;
export function loadCanvasKit(): Promise<CanvasKit> {
  if (!ckPromise) {
    const init = require("canvaskit-wasm") as (opts: { locateFile(f: string): string }) => Promise<CanvasKit>;
    const dir = dirname(require.resolve("canvaskit-wasm/package.json"));
    ckPromise = init({ locateFile: (f) => join(dir, "bin", f) });
  }
  return ckPromise;
}

export interface BundledFontFile extends FontRegistryEntry {
  path: string;
}

/** Reads the bundled fonts of @tagwerk/fonts-default and returns registry entries with content-addressed ids. */
export async function loadBundledFonts(): Promise<{ entries: BundledFontFile[]; bytes: Map<string, Uint8Array> }> {
  const { BUNDLED_FONTS } = await import("@tagwerk/fonts-default");
  const dir = dirname(require.resolve("@tagwerk/fonts-default/fonts/OFL-inter.txt"));
  const entries: BundledFontFile[] = [];
  const bytes = new Map<string, Uint8Array>();
  for (const f of BUNDLED_FONTS) {
    const path = join(dir, f.file);
    const data = new Uint8Array(await readFile(path));
    const assetId = `sha256:${createHash("sha256").update(data).digest("hex")}`;
    entries.push({ assetId, family: f.family, weight: f.weight, style: f.style, source: "bundled", path });
    bytes.set(assetId, data);
  }
  return { entries, bytes };
}

export function memoryFontProvider(entries: FontRegistryEntry[], bytes: Map<string, Uint8Array>): FontProvider {
  return {
    list: () => entries,
    load: async (id) => {
      const b = bytes.get(id);
      if (!b) throw new Error(`font ${id} not found`);
      return b;
    },
  };
}

/** Convenience: engine with bundled fonts and the given asset provider. */
export async function createNodeEngine(assets: AssetProvider = { load: async (id) => { throw new Error(`asset ${id} not found`); } }) {
  const [canvasKit, fonts] = await Promise.all([loadCanvasKit(), loadBundledFonts()]);
  const engine = await RenderEngine.create({ canvasKit, yoga, fonts: memoryFontProvider(fonts.entries, fonts.bytes), assets });
  return { engine, fonts };
}
export { encodeMonoPng, decodeMonoPng, encodeGray8Png } from "./png.ts";

/** Engine with caller-provided font/asset providers (hub render workers). */
export async function createEngine(fonts: FontProvider, assets: AssetProvider): Promise<RenderEngine> {
  return RenderEngine.create({ canvasKit: await loadCanvasKit(), yoga, fonts, assets });
}
