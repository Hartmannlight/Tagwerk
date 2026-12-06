// rasterizeDocument (spec 4.8) – runs inside a render worker. PDF via poppler `pdftoppm` (no shell, throw-away
// directory, 30 s timeout, at most `maxPages`), PNG/JPEG/WebP via CanvasKit, PWG/URF via the own decoders.
import { execFile } from "node:child_process";
import { mkdtemp, open, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Diagnostic } from "@tagwerk/label-format";
import {
  decodePgm,
  decodePwgRaster,
  decodeUrf,
  outputTransform,
  placePage,
  sniffFormat,
  type GrayPage,
} from "@tagwerk/render";
import { encodeMonoPng, loadCanvasKit } from "@tagwerk/render/node";
import type { RasterizeTask, RasterizeTaskResult } from "./types.ts";

const run = promisify(execFile);
const TIMEOUT_MS = 30_000;

/** The job service maps errors named like this to `document_format_not_supported`. */
export class UnsupportedDocument extends Error {
  override name = "UnsupportedDocument";
}

/** 1-based page numbers selected by `ranges` (all when absent), in document order. */
export function selectPages(total: number, ranges?: [number, number][]): number[] {
  const out: number[] = [];
  for (let n = 1; n <= total; n++) if (!ranges?.length || ranges.some(([lo, hi]) => n >= lo && n <= hi)) out.push(n);
  return out;
}

async function pdfPages(path: string, dpi: number, maxPages: number, ranges?: [number, number][]) {
  const info = await run("pdfinfo", [path], { timeout: TIMEOUT_MS }).catch(() => {
    throw new UnsupportedDocument("PDF konnte nicht gelesen werden");
  });
  const total = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1] ?? 0);
  const selected = selectPages(total, ranges);
  const wanted = selected.slice(0, maxPages);
  // contiguous runs → one pdftoppm call each (no shell, throw-away directory)
  const runs: [number, number][] = [];
  for (const n of wanted) {
    const last = runs.at(-1);
    if (last && last[1] === n - 1) last[1] = n;
    else runs.push([n, n]);
  }
  const dir = await mkdtemp(join(tmpdir(), "tagwerk-pdf-"));
  try {
    const pages: GrayPage[] = [];
    for (const [f, l] of runs) {
      await run("pdftoppm", ["-gray", "-r", String(dpi), "-cropbox", "-f", String(f), "-l", String(l), path, join(dir, `r${f}`)], {
        timeout: TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      const files = (await readdir(dir))
        .filter((x) => x.startsWith(`r${f}-`) && x.endsWith(".pgm"))
        .sort((x, y) => Number(/(\d+)\.pgm$/.exec(x)![1]) - Number(/(\d+)\.pgm$/.exec(y)![1]));
      for (const x of files) pages.push(decodePgm(new Uint8Array(await readFile(join(dir, x))), dpi));
    }
    return { total: selected.length, pages };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function head(path: string): Promise<Uint8Array> {
  const fh = await open(path, "r");
  try {
    const b = new Uint8Array(16);
    const { bytesRead } = await fh.read(b, 0, 16, 0);
    return b.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function imagePage(bytes: Uint8Array): Promise<GrayPage> {
  const ck = await loadCanvasKit();
  const img = ck.MakeImageFromEncoded(bytes);
  if (!img) throw new UnsupportedDocument("Bild konnte nicht gelesen werden");
  try {
    const width = img.width();
    const height = img.height();
    if (width * height > 50_000_000) throw new UnsupportedDocument("Bild ist zu groß");
    const rgba = img.readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array | null;
    if (!rgba) throw new UnsupportedDocument("Bild konnte nicht gelesen werden");
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i++) {
      const a = rgba[i * 4 + 3]! / 255;
      const l = 0.299 * rgba[i * 4]! + 0.587 * rgba[i * 4 + 1]! + 0.114 * rgba[i * 4 + 2]!;
      gray[i] = Math.round(l * a + 255 * (1 - a)); // transparent = white paper
    }
    return { width, height, dpi: null, gray };
  } finally {
    img.delete();
  }
}

export async function rasterize(task: RasterizeTask): Promise<RasterizeTaskResult> {
  const t0 = performance.now();
  const sniffed = sniffFormat(await head(task.path));
  const declared = task.mime && task.mime !== "application/octet-stream" ? task.mime : null;
  // the signature wins over a wrong declaration (pdl-override-supported = attempted)
  const format = sniffed ?? declared;
  let total: number;
  let pages: GrayPage[];
  switch (format) {
    case "application/pdf": {
      const r = await pdfPages(task.path, task.target.dpi, task.maxPages, task.pageRanges);
      total = r.total;
      pages = r.pages;
      break;
    }
    case "image/pwg-raster":
    case "image/urf": {
      const all =
        format === "image/urf"
          ? decodeUrf(new Uint8Array(await readFile(task.path)))
          : decodePwgRaster(new Uint8Array(await readFile(task.path)));
      const sel = selectPages(all.length, task.pageRanges);
      total = sel.length;
      pages = sel.slice(0, task.maxPages).map((n) => all[n - 1]!);
      break;
    }
    case "image/png":
    case "image/jpeg":
    case "image/webp":
      pages = selectPages(1, task.pageRanges).length ? [await imagePage(new Uint8Array(await readFile(task.path)))] : [];
      total = pages.length;
      break;
    default:
      throw new UnsupportedDocument(`Dokumentformat ${declared ?? "unbekannt"} wird nicht unterstützt`);
  }
  if (!pages.length) throw new UnsupportedDocument("Dokument enthält keine Seiten");
  const diagnostics: Diagnostic[] = [];
  const out: RasterizeTaskResult["pages"] = [];
  // PWG/Apple raster arrive already imposed by the client: orientation-requested applies to PDF and images only
  const opts = format === "image/pwg-raster" || format === "image/urf" ? { ...task.opts, rotate: "auto" as const } : task.opts;
  for (let i = 0; i < pages.length; i++) {
    const placed = placePage(pages[i]!, task.target, opts);
    if ("mismatch" in placed)
      return { format, totalPages: total, pages: [], diagnostics, mismatch: { ...placed.mismatch, page: i + 1 }, ms: performance.now() - t0 };
    const bm = outputTransform(placed.bitmap, task.transform, diagnostics, `page-${i + 1}`);
    out.push({ png: encodeMonoPng(bm), widthDots: bm.widthDots, heightDots: bm.heightDots });
  }
  if (total > pages.length)
    diagnostics.push({
      severity: "warning",
      code: "pages_truncated",
      message: `Nur die ersten ${pages.length} von ${total} Seiten werden gedruckt`,
    });
  return { format, totalPages: total, pages: out, diagnostics, ms: performance.now() - t0 };
}
