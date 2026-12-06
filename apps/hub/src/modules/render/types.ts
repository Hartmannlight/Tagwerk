import type { Diagnostic, LabelDocument } from "@tagwerk/label-format";
import type { FontRegistryEntry, RasterOptions, RasterTarget, RenderContext } from "@tagwerk/render";

/** One label = one page of one record of one copy (spec 4.9). */
export interface RenderLabelSpec {
  index: number;
  recordIndex: number;
  copyIndex: number;
  data: Record<string, unknown>;
  ctx: RenderContext;
}

export interface RenderTask {
  kind: "mono";
  doc: LabelDocument;
  labels: RenderLabelSpec[];
  fonts: FontRegistryEntry[];
  /** documents of referenced components, key `${id}@${version}` */
  components?: Record<string, LabelDocument>;
}

export interface PreviewTask {
  kind: "preview";
  doc: LabelDocument;
  data: Record<string, unknown>;
  ctx: RenderContext;
  fonts: FontRegistryEntry[];
  pxPerMm: number;
  mode: "gray" | "mono";
  components?: Record<string, LabelDocument>;
}

export interface RenderedLabel {
  index: number;
  recordIndex: number;
  copyIndex: number;
  pageId: string;
  /** 1-bit PNG */
  png: Uint8Array;
  widthDots: number;
  heightDots: number;
}

export interface RenderTaskResult {
  engineVersion: string;
  labels: RenderedLabel[];
  diagnostics: Diagnostic[];
  ms: number;
}

export interface PreviewTaskResult {
  engineVersion: string;
  pages: { pageId: string; width: number; height: number; png: Uint8Array }[];
  diagnostics: Diagnostic[];
}

/** Foreign document → label bitmaps (spec 4.8). The file is read by the worker. */
export interface RasterizeTask {
  kind: "rasterize";
  path: string;
  /** declared MIME type; null or application/octet-stream = sniffed */
  mime: string | null;
  target: RasterTarget;
  opts: RasterOptions;
  transform: Pick<RenderContext, "dpi" | "calibration" | "outputRotation" | "media">;
  maxPages: number;
  /** only these pages (1-based, inclusive); counted against the total */
  pageRanges?: [number, number][];
}

export interface RasterizeTaskResult {
  format: string;
  /** pages in the document (may exceed the rastered ones, capped at maxPages) */
  totalPages: number;
  pages: { png: Uint8Array; widthDots: number; heightDots: number }[];
  diagnostics: Diagnostic[];
  mismatch?: { sourceWidthMm: number; sourceHeightMm: number; page: number };
  ms: number;
}
