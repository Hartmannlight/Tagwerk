import type { Builtins, ComponentResolver, Diagnostic, FontRef, Locale, ResolvedSize } from "@tagwerk/label-format";

export interface FontRegistryEntry {
  assetId: string;
  family: string;
  weight: number;
  style: "normal" | "italic";
  postscriptName?: string;
  source?: "bundled" | "uploaded";
}

/** Delivers font bytes (TTF/OTF) by asset id and lists the registry used for FontRef resolution. */
export interface FontProvider {
  list(): FontRegistryEntry[];
  load(assetId: string): Promise<Uint8Array>;
  /** optional override; default: CSS-like matching over list() (spec 4.7) */
  resolve?(ref: FontRef): FontRegistryEntry | undefined;
}

/** Images by asset id. */
export interface AssetProvider {
  load(assetId: string): Promise<Uint8Array>;
}

export interface RenderContext {
  size: ResolvedSize;
  dpi: number;
  locale: Locale;
  timeZone: string;
  builtins: Builtins;
  calibration?: { offsetXMm: number; offsetYMm: number };
  outputRotation?: 0 | 90 | 180 | 270;
  /** `alignment`: how the printer guides the media under the head (spec 8.2); wider labels are cropped accordingly. */
  media?: { widthMm: number; lengthMm: number | null; printWidthDots: number; alignment?: "left" | "center" };
  components?: ComponentResolver;
}

export interface MonoBitmap {
  widthDots: number;
  heightDots: number;
  dpi: number;
  /** ceil(width/8) */
  stride: number;
  /** 1 = black, MSB = leftmost pixel, row 0 = leading edge */
  data: Uint8Array;
}

export interface LayoutEntry {
  nodeId: string;
  pageId: string;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  rotation: number;
  visible: boolean;
  resolvedText?: string;
  appliedFontSizeMm?: number;
  lines?: number;
  /** set for cut lines (D-170) */
  role?: "cut";
}

export interface LayoutResult {
  pages: { pageId: string; widthMm: number; heightMm: number }[];
  nodes: LayoutEntry[];
  diagnostics: Diagnostic[];
}

export interface MonoRenderResult {
  engineVersion: string;
  pages: { pageId: string; bitmap: MonoBitmap }[];
  diagnostics: Diagnostic[];
  layout: LayoutResult;
}

export interface PreviewResult {
  engineVersion: string;
  pages: { pageId: string; width: number; height: number; rgba: Uint8Array }[];
  diagnostics: Diagnostic[];
  layout: LayoutResult;
}

export interface RenderRequirements {
  fonts: string[];
  images: string[];
}
