// RenderEngine (spec 04): Yoga layout + CanvasKit CPU raster + 1-bit output. Same code in browser and hub.
import type { Canvas, CanvasKit, Paint, Paragraph, TypefaceFontProvider } from "canvaskit-wasm";
import type * as YogaNS from "yoga-layout";
import {
  evaluateCondition,
  evaluateRaw,
  evaluateTemplate,
  expandDocument,
  itemEvalContext,
  prefixIds,
  makeEvalContext,
  stringify,
  type BarcodeNode,
  type DataScope,
  type Diagnostic,
  type EvalContext,
  type FontRef,
  type FrameNode,
  type ImageNode,
  type LabelDocument,
  type LabelNode,
  type RepeatSpec,
  type Length,
  type Sides,
  type Span,
  type TableNode,
  type TextNode,
  type TextStyle,
} from "@tagwerk/label-format";
import { DEFAULT_QUIET_ZONE, encodeBarcode, isSquare, BarcodeValueError, type Encoded } from "./barcode.ts";
import { bitmapToRgba, cropWidth, normalizeBitmap, packRgba, rotateBitmap, shiftBitmap } from "./bitmap.ts";
import { ditherLuma, rgbaToLuma } from "./dither.ts";
import { DEFAULT_FONT, FALLBACK_CHAIN, resolveFontRef } from "./fonts.ts";
import { LruCache } from "./lru.ts";
import type {
  AssetProvider,
  FontProvider,
  FontRegistryEntry,
  LayoutEntry,
  LayoutResult,
  MonoBitmap,
  MonoRenderResult,
  PreviewResult,
  RenderContext,
  RenderRequirements,
} from "./types.ts";

type YogaModule = typeof YogaNS;
type YNode = YogaNS.Node;

export const ENGINE_VERSION = "tagwerk-render/0.1.0 canvaskit-wasm/0.42.0 yoga-layout/3.2.1 bwip-js/4.11.4";

/** Text is shaped in 1/100 mm units (avoids paragraph rounding at small sizes). */
const TU = 100;
const ELLIPSIS = "…";
const DEFAULT_SIZE_MM = 4;
const DEFAULT_LINE_HEIGHT = 1.15;
/** upper bound of elements of one repeat frame (D-171) */
const REPEAT_MAX = 200;
/** default dash of a cut line (D-170), mm */
const CUT_DASH: [number, number] = [1.2, 0.8];
const CAP_HEIGHT_RATIO = 0.727;

// ------------------------------------------------------------------------------------------------
// Resolved tree

interface TextRun {
  text: string;
  aliases: string[];
  weight: number;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  scale: number;
}
interface TextSpec {
  runs: TextRun[];
  lineHeight: number;
  letterSpacingMm: number;
  alignH: "left" | "center" | "right" | "justify";
  wrap: "word" | "char" | "none";
}

interface RNode {
  node: LabelNode;
  children: RNode[];
  text?: string;
  textSpec?: TextSpec;
  barcode?: { enc: Encoded | null; error?: string; text: string };
  image?: { key: string | null };
  rows?: string[][];
  // layout (mm, relative to parent content origin of the current frame)
  x: number;
  y: number;
  w: number;
  h: number;
  /** rotation applied around the box (0/90/180/270 in flow, any in absolute) */
  rot: number;
  /** content dimensions (swapped for 90/270) */
  cw: number;
  ch: number;
  appliedSizeMm?: number;
  lines?: number;
  yoga?: YNode;
}

interface PageState {
  pageId: string;
  diags: Diagnostic[];
  entries: LayoutEntry[];
}

// ------------------------------------------------------------------------------------------------

export interface EngineOptions {
  canvasKit: CanvasKit;
  /** the yoga-layout module namespace (`import * as yoga from "yoga-layout"`) */
  yoga: YogaModule;
  fonts: FontProvider;
  assets: AssetProvider;
}

interface LoadedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export class RenderEngine {
  readonly ck: CanvasKit;
  readonly Y: YogaModule;
  readonly fonts: FontProvider;
  readonly assets: AssetProvider;
  private fontProvider: TypefaceFontProvider;
  private loadedFonts = new Set<string>();
  private images = new Map<string, LoadedImage | null>();
  private measureCache = new LruCache<string, { height: number; lines: number; longest: number; maxIntrinsic: number; minIntrinsic: number }>(5000);
  private ditherCache = new LruCache<string, Uint8Array>(200);
  private yogaConfig: YogaNS.Config;

  static async create(opts: EngineOptions): Promise<RenderEngine> {
    return new RenderEngine(opts);
  }

  private constructor(opts: EngineOptions) {
    this.ck = opts.canvasKit;
    this.Y = opts.yoga;
    this.fonts = opts.fonts;
    this.assets = opts.assets;
    this.fontProvider = this.ck.TypefaceFontProvider.Make();
    this.yogaConfig = this.Y.default.Config.create();
    this.yogaConfig.setPointScaleFactor(1000);
    this.yogaConfig.setUseWebDefaults(false);
  }

  // ---------------------------------------------------------------------------------------------
  // Fonts

  private entries(): FontRegistryEntry[] {
    return this.fonts.list();
  }

  private resolveRef(ref: FontRef): FontRegistryEntry | undefined {
    return this.fonts.resolve ? this.fonts.resolve(ref) : resolveFontRef(ref, this.entries());
  }

  /** Alias chain (asset ids) for a font request: requested font, then the fallback chain. */
  private aliasChain(ref: FontRef, diags?: Diagnostic[], nodeId?: string): { aliases: string[]; weight: number; italic: boolean } {
    const weight = ref.weight ?? 400;
    const italic = ref.style === "italic";
    const aliases: string[] = [];
    const primary = this.resolveRef(ref);
    if (primary) aliases.push(primary.assetId);
    else diags?.push({ severity: "warning", code: "font_missing", message: `Schrift "${ref.family}" nicht vorhanden – Ersatzschrift`, nodeId, details: { family: ref.family } });
    for (const fam of FALLBACK_CHAIN) {
      const e = this.resolveRef({ family: fam, weight, style: ref.style });
      if (e && !aliases.includes(e.assetId)) aliases.push(e.assetId);
    }
    return { aliases, weight: primary?.weight ?? weight, italic: primary ? primary.style === "italic" : italic };
  }

  // ---------------------------------------------------------------------------------------------
  // Requirements / preload

  requirements(doc: LabelDocument, data: Record<string, unknown>, ctx: RenderContext): RenderRequirements {
    const fonts = new Set<string>();
    const images = new Set<string>();
    const { doc: expanded } = expandDocument(doc, this.expandOpts(doc, data, ctx));
    const evalCtx = makeEvalContext(this.scope(doc, data, ctx));
    const addFont = (ref: FontRef | undefined) => {
      for (const a of this.aliasChain({ ...DEFAULT_FONT, ...(doc.defaults?.font ?? {}), ...(ref ?? {}) }).aliases) fonts.add(a);
    };
    addFont(undefined);
    addFont({ family: "Inter", weight: 700 });
    const walk = (n: LabelNode) => {
      switch (n.type) {
        case "text":
          addFont(n.style?.font);
          if (Array.isArray(n.content)) for (const s of n.content) addFont(spanFont(s, n.style?.font, doc));
          if (Array.isArray(n.content) ? n.content.some((s) => s.bold) : false) addFont({ ...(n.style?.font ?? DEFAULT_FONT), weight: 700 });
          break;
        case "barcode":
          addFont(n.humanReadableStyle?.font);
          break;
        case "table":
          addFont(n.style?.font);
          addFont({ ...(n.style?.font ?? DEFAULT_FONT), weight: 700 });
          break;
        case "image": {
          const key = this.imageKey(n, evalCtx);
          if (key) images.add(key);
          break;
        }
        case "frame":
          n.children.forEach(walk);
          break;
      }
    };
    for (const p of expanded.pages) walk(p.root);
    return { fonts: [...fonts], images: [...images] };
  }

  async preload(req: RenderRequirements): Promise<void> {
    await Promise.all(
      req.fonts
        .filter((f) => !this.loadedFonts.has(f))
        .map(async (assetId) => {
          const bytes = await this.fonts.load(assetId);
          this.registerFont(assetId, bytes);
        }),
    );
    await Promise.all(
      req.images
        .filter((k) => !this.images.has(k))
        .map(async (key) => {
          try {
            const bytes = key.startsWith("data:") ? decodeDataUrl(key) : await this.assets.load(key);
            this.images.set(key, this.decodeImage(bytes));
          } catch {
            this.images.set(key, null);
          }
        }),
    );
  }

  registerFont(assetId: string, bytes: Uint8Array) {
    if (this.loadedFonts.has(assetId)) return;
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    this.fontProvider.registerFont(buf, assetId);
    this.loadedFonts.add(assetId);
  }

  private decodeImage(bytes: Uint8Array): LoadedImage | null {
    const img = this.ck.MakeImageFromEncoded(bytes);
    if (!img) return null;
    const width = img.width();
    const height = img.height();
    if (width * height > 25_000_000) {
      img.delete();
      return null;
    }
    const rgba = img.readPixels(0, 0, {
      width,
      height,
      colorType: this.ck.ColorType.RGBA_8888,
      alphaType: this.ck.AlphaType.Unpremul,
      colorSpace: this.ck.ColorSpace.SRGB,
    }) as Uint8Array | null;
    img.delete();
    if (!rgba) return null;
    return { width, height, rgba: new Uint8Array(rgba) };
  }

  // ---------------------------------------------------------------------------------------------
  // Public render API

  layout(doc: LabelDocument, data: Record<string, unknown>, ctx: RenderContext): LayoutResult {
    const prepared = this.prepare(doc, data, ctx);
    for (const p of prepared.pages) this.freeTree(p.tree);
    return prepared.layout;
  }

  renderMono(doc: LabelDocument, data: Record<string, unknown>, ctx: RenderContext): MonoRenderResult {
    const prepared = this.prepare(doc, data, ctx);
    const diagnostics = [...prepared.layout.diagnostics];
    const pages: MonoRenderResult["pages"] = [];
    for (const p of prepared.pages) {
      const { rgba, width, height } = this.drawPage(p, ctx, prepared.evalCtx, diagnostics);
      let bm: MonoBitmap = packRgba(rgba, width, height, ctx.dpi);
      bm = this.pageTransform(bm, ctx, diagnostics, p.pageId);
      pages.push({ pageId: p.pageId, bitmap: normalizeBitmap(bm) });
      this.freeTree(p.tree);
    }
    return { engineVersion: ENGINE_VERSION, pages, diagnostics: dedupe(diagnostics), layout: prepared.layout };
  }

  renderPreview(
    doc: LabelDocument,
    data: Record<string, unknown>,
    ctx: RenderContext,
    opts: { pxPerMm?: number; mode: "gray" | "mono" },
  ): PreviewResult {
    const prepared = this.prepare(doc, data, ctx);
    const diagnostics = [...prepared.layout.diagnostics];
    const pages: PreviewResult["pages"] = [];
    for (const p of prepared.pages) {
      const drawn = this.drawPage(p, ctx, prepared.evalCtx, diagnostics);
      let rgba: Uint8Array = drawn.rgba;
      let width = drawn.width;
      let height = drawn.height;
      if (opts.mode === "mono") {
        const bm = this.pageTransform(packRgba(rgba, width, height, ctx.dpi), ctx, diagnostics, p.pageId);
        rgba = bitmapToRgba(bm);
        width = bm.widthDots;
        height = bm.heightDots;
      }
      if (opts.pxPerMm && Math.abs(opts.pxPerMm - ctx.dpi / 25.4) > 1e-6) {
        const scaled = this.scaleRgba(rgba, width, height, opts.pxPerMm / (ctx.dpi / 25.4), opts.mode === "mono");
        rgba = scaled.rgba;
        width = scaled.width;
        height = scaled.height;
      }
      pages.push({ pageId: p.pageId, width, height, rgba });
      this.freeTree(p.tree);
    }
    return { engineVersion: ENGINE_VERSION, pages, diagnostics: dedupe(diagnostics), layout: prepared.layout };
  }

  // ---------------------------------------------------------------------------------------------
  // Preparation: expand, bind, layout

  private scope(doc: LabelDocument, data: Record<string, unknown>, ctx: RenderContext, pageIndex = 0): DataScope {
    const page = doc.pages[pageIndex];
    return {
      locale: ctx.locale,
      timeZone: ctx.timeZone,
      builtins: { ...ctx.builtins, page: { index: pageIndex + 1, count: doc.pages.length, name: page?.name ?? "" } },
      fields: doc.fields,
      data,
      labelWidthMm: ctx.size.rotation % 180 === 0 ? ctx.size.layoutWidthMm : ctx.size.layoutWidthMm,
      labelHeightMm: ctx.size.layoutHeightMm,
    };
  }

  private expandOpts(doc: LabelDocument, data: Record<string, unknown>, ctx: RenderContext) {
    return {
      components: ctx.components,
      evalCtx: makeEvalContext(this.scope(doc, data, ctx)),
      labelWidthMm: ctx.size.layoutWidthMm,
      labelHeightMm: ctx.size.layoutHeightMm,
    };
  }

  private imageKey(n: ImageNode, evalCtx: EvalContext): string | null {
    if ("assetId" in n.source) return n.source.assetId;
    let v: unknown;
    try {
      v = evaluateRaw(n.source.binding, evalCtx);
    } catch {
      return null;
    }
    if (v && typeof v === "object" && typeof (v as { assetId?: unknown }).assetId === "string") return (v as { assetId: string }).assetId;
    if (typeof v === "string" && v.trim()) return v.trim();
    return null;
  }

  private prepare(doc: LabelDocument, data: Record<string, unknown>, ctx: RenderContext) {
    const diagnostics: Diagnostic[] = [];
    const { doc: expanded, diagnostics: expDiags } = expandDocument(doc, this.expandOpts(doc, data, ctx));
    diagnostics.push(...expDiags);
    const entries: LayoutEntry[] = [];
    const pages: { pageId: string; tree: RNode; widthMm: number; heightMm: number; state: PageState }[] = [];
    const evalCtx0 = makeEvalContext(this.scope(doc, data, ctx));
    expanded.pages.forEach((page, idx) => {
      const scope = this.scope(expanded, data, ctx, idx);
      const evalCtx = makeEvalContext(scope);
      const state: PageState = { pageId: page.id, diags: diagnostics, entries };
      const tree = this.resolveNode(page.root, expanded, scope, evalCtx, state)!;
      const W = ctx.size.layoutWidthMm;
      let H = ctx.size.layoutHeightMm;
      if (ctx.size.autoLength) {
        H = this.layoutRoot(tree, W, undefined, state, ctx);
        H = Math.min(ctx.size.autoLength.maxMm, Math.max(ctx.size.autoLength.minMm, H));
      }
      this.layoutRoot(tree, W, H, state, ctx);
      this.collectEntries(tree, page.id, 0, 0, state, ctx);
      pages.push({ pageId: page.id, tree, widthMm: W, heightMm: H, state });
    });
    const layout: LayoutResult = { pages: pages.map((p) => ({ pageId: p.pageId, widthMm: p.widthMm, heightMm: p.heightMm })), nodes: entries, diagnostics };
    return { pages, layout, evalCtx: evalCtx0 };
  }

  private resolveText(s: string, evalCtx: EvalContext, state: PageState, nodeId: string): string {
    try {
      return evaluateTemplate(s, evalCtx);
    } catch (e) {
      state.diags.push({ severity: "error", code: (e as { code?: string }).code ?? "binding_error", message: String((e as Error).message), nodeId, pageId: state.pageId });
      return "";
    }
  }

  /**
   * D-171: the children of a repeat frame once per list element. The first element keeps the node ids (so the designer
   * can select it), further ones are prefixed "<n>~" (n = 2, 3, …).
   */
  private resolveRepeat(n: FrameNode, rep: RepeatSpec, r: RNode, doc: LabelDocument, scope: DataScope, evalCtx: EvalContext, state: PageState) {
    const raw = evalCtx.lookup([rep.field]);
    const list = Array.isArray(raw) ? raw.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)) : [];
    const max = Math.min(rep.max ?? REPEAT_MAX, REPEAT_MAX);
    if (list.length > max)
      state.diags.push({ severity: "warning", code: "repeat_truncated", message: `Nur ${max} von ${list.length} Einträgen gezeichnet`, nodeId: n.id, pageId: state.pageId, details: { drawn: max, total: list.length } });
    const shown = list.slice(0, max);
    const itemFields = doc.fields.find((f) => f.key === rep.field)?.itemFields;
    shown.forEach((item, i) => {
      const ctx = itemEvalContext(evalCtx, item, i + 1, shown.length, itemFields);
      for (const c of n.children) {
        const node = i === 0 ? c : prefixIds(c, `${i + 1}~`);
        const rc = this.resolveNode(node, doc, scope, ctx, state);
        if (rc) r.children.push(rc);
      }
    });
    if (!shown.length) for (const c of n.children) state.entries.push(hiddenEntry(c, state.pageId));
  }

  private resolveNode(n: LabelNode, doc: LabelDocument, scope: DataScope, evalCtx: EvalContext, state: PageState): RNode | null {
    if (n.visibleWhen && !evaluateCondition(n.visibleWhen, scope, evalCtx)) {
      state.entries.push(hiddenEntry(n, state.pageId));
      return null;
    }
    const r: RNode = { node: n, children: [], x: 0, y: 0, w: 0, h: 0, rot: normRot(n.rotation ?? 0), cw: 0, ch: 0 };
    switch (n.type) {
      case "frame":
        if (n.repeat) {
          this.resolveRepeat(n, n.repeat, r, doc, scope, evalCtx, state);
          break;
        }
        for (const c of n.children) {
          const rc = this.resolveNode(c, doc, scope, evalCtx, state);
          if (rc) r.children.push(rc);
        }
        break;
      case "text": {
        const tf = n.style?.transform;
        const tx = (s: string) => (tf === "uppercase" ? s.toLocaleUpperCase(scope.locale) : tf === "lowercase" ? s.toLocaleLowerCase(scope.locale) : s);
        const spans: Span[] = typeof n.content === "string" ? [{ text: n.content }] : n.content;
        const resolved = spans.map((s) => ({ ...s, text: tx(this.resolveText(s.text, evalCtx, state, n.id)) }));
        r.text = resolved.map((s) => s.text).join("");
        if ((n.hideWhenEmpty ?? true) && r.text.trim() === "") {
          state.entries.push(hiddenEntry(n, state.pageId, r.text));
          return null;
        }
        r.textSpec = this.textSpec(n, resolved, doc, state);
        break;
      }
      case "barcode": {
        const value = this.resolveText(n.value, evalCtx, state, n.id);
        if ((n.hideWhenEmpty ?? true) && value === "") {
          state.entries.push(hiddenEntry(n, state.pageId, value));
          return null;
        }
        try {
          r.barcode = { enc: encodeBarcode(n, value), text: value };
        } catch (e) {
          const msg = e instanceof BarcodeValueError ? e.message : String(e);
          state.diags.push({ severity: "error", code: "barcode_invalid_value", message: `Barcode-Wert ungültig: ${msg}`, nodeId: n.id, pageId: state.pageId });
          r.barcode = { enc: null, error: msg, text: value };
        }
        r.text = value;
        break;
      }
      case "image":
        r.image = { key: this.imageKey(n, evalCtx) };
        if (!r.image.key) {
          state.entries.push(hiddenEntry(n, state.pageId));
          return null;
        }
        break;
      case "table": {
        let rows: string[][] = [];
        if (Array.isArray(n.rows)) rows = n.rows.map((row) => row.map((c) => this.resolveText(c, evalCtx, state, n.id)));
        else {
          let v: unknown;
          try {
            v = evaluateRaw(n.rows.binding, evalCtx);
          } catch {
            v = [];
          }
          if (Array.isArray(v)) rows = v.map((row) => (Array.isArray(row) ? row.map((c) => stringify(c, evalCtx)) : [stringify(row, evalCtx)]));
        }
        r.rows = rows;
        break;
      }
    }
    return r;
  }

  private textSpec(n: TextNode, spans: Span[], doc: LabelDocument, state: PageState): TextSpec {
    const base: FontRef = { ...DEFAULT_FONT, ...(doc.defaults?.font ?? {}), ...(n.style?.font ?? {}) };
    const runs: TextRun[] = spans.map((s) => {
      const ref = spanFont(s, n.style?.font, doc) ?? base;
      const chain = this.aliasChain(ref, state.diags, n.id);
      return {
        text: s.text,
        aliases: chain.aliases,
        weight: chain.weight,
        italic: chain.italic,
        underline: s.underline ?? n.style?.underline ?? false,
        strike: n.style?.strike ?? false,
        scale: s.scale ?? 1,
      };
    });
    return {
      runs,
      lineHeight: n.style?.lineHeight ?? doc.defaults?.lineHeight ?? DEFAULT_LINE_HEIGHT,
      letterSpacingMm: n.style?.letterSpacingMm ?? 0,
      alignH: n.alignH ?? "left",
      wrap: n.wrap ?? "word",
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Paragraphs

  private buildParagraph(spec: TextSpec, sizeMm: number, opts: { maxLines?: number; ellipsis?: boolean; alignOverride?: TextSpec["alignH"] } = {}): Paragraph {
    const ck = this.ck;
    const align = opts.alignOverride ?? spec.alignH;
    const style = new ck.ParagraphStyle({
      textAlign: align === "center" ? ck.TextAlign.Center : align === "right" ? ck.TextAlign.Right : align === "justify" ? ck.TextAlign.Justify : ck.TextAlign.Left,
      maxLines: opts.maxLines,
      ellipsis: opts.ellipsis ? ELLIPSIS : undefined,
      applyRoundingHack: false,
      textStyle: { fontSize: sizeMm * TU, color: ck.BLACK },
    } as never);
    const builder = ck.ParagraphBuilder.MakeFromFontProvider(style, this.fontProvider);
    for (const run of spec.runs) {
      builder.pushStyle(
        new ck.TextStyle({
          color: ck.BLACK,
          fontFamilies: run.aliases,
          fontSize: sizeMm * run.scale * TU,
          fontStyle: { weight: { value: run.weight } as never, slant: run.italic ? ck.FontSlant.Italic : ck.FontSlant.Upright },
          heightMultiplier: spec.lineHeight,
          halfLeading: true,
          letterSpacing: spec.letterSpacingMm * TU,
          decoration: (run.underline ? ck.UnderlineDecoration : 0) | (run.strike ? ck.LineThroughDecoration : 0),
          decorationThickness: 1,
          decorationColor: ck.BLACK,
        }),
      );
      let text = run.text.replace(/\r\n?/g, "\n");
      if (spec.wrap === "char") text = insertBreakOpportunities(text);
      builder.addText(text);
      builder.pop();
    }
    const p = builder.build();
    builder.delete();
    return p;
  }

  private measure(spec: TextSpec, sizeMm: number, widthMm: number, maxLines?: number) {
    const key = `${JSON.stringify(spec)}|${sizeMm}|${widthMm}|${maxLines ?? ""}`;
    const hit = this.measureCache.get(key);
    if (hit) return hit;
    const p = this.buildParagraph(spec, sizeMm);
    p.layout(spec.wrap === "none" || !Number.isFinite(widthMm) ? 1e7 : Math.max(1, widthMm * TU));
    const res = {
      height: p.getHeight() / TU,
      lines: p.getLineMetrics().length,
      longest: p.getLongestLine() / TU,
      maxIntrinsic: p.getMaxIntrinsicWidth() / TU,
      minIntrinsic: p.getMinIntrinsicWidth() / TU,
    };
    p.delete();
    this.measureCache.set(key, res);
    return res;
  }

  /** Fit algorithm (spec 4.4). */
  private fitText(r: RNode, widthMm: number, heightMm: number, state: PageState): { sizeMm: number; overflow: boolean } {
    const n = r.node as TextNode;
    const spec = r.textSpec!;
    const nominal = n.style?.sizeMm ?? DEFAULT_SIZE_MM;
    const fit = n.fit ?? { mode: "shrink", minSizeMm: 1.5 };
    let lo: number;
    let hi: number;
    switch (fit.mode) {
      case "none":
        lo = hi = nominal;
        break;
      case "shrink":
        lo = Math.min(fit.minSizeMm ?? 1.5, nominal);
        hi = nominal;
        break;
      case "grow":
        lo = nominal;
        hi = Math.max(fit.maxSizeMm ?? 100, nominal);
        break;
      case "both":
        lo = fit.minSizeMm ?? 1.5;
        hi = Math.max(fit.maxSizeMm ?? 100, lo);
        break;
    }
    // DEC-007: prefer sizes at which no word has to be broken; fall back to the spec criterion.
    const fitsWith = (strict: boolean) => (s: number) => {
      const m = this.measure(spec, s, widthMm);
      if (m.height > heightMm + 1e-6) return false;
      if (n.maxLines !== undefined && m.lines > n.maxLines) return false;
      if (m.longest > widthMm + 1e-6) return false;
      if (strict && spec.wrap === "word" && this.measure(spec, s, Infinity).minIntrinsic > widthMm + 1e-6) return false;
      return true;
    };
    let fits = fitsWith(true);
    if (fits(hi)) return { sizeMm: hi, overflow: false };
    if (!fits(lo)) fits = fitsWith(false);
    if (fits(hi)) return { sizeMm: hi, overflow: false };
    if (!fits(lo) || lo === hi) {
      void state;
      return { sizeMm: lo, overflow: true };
    }
    // binary search on the 0.05 mm grid
    let a = 0;
    let b = Math.floor((hi - lo) / 0.05);
    let iter = 0;
    while (a < b && iter < 14) {
      const mid = Math.ceil((a + b) / 2);
      if (fits(round3(lo + mid * 0.05))) a = mid;
      else b = mid - 1;
      iter++;
    }
    return { sizeMm: round3(lo + a * 0.05), overflow: false };
  }

  // ---------------------------------------------------------------------------------------------
  // Layout (Yoga)

  private layoutRoot(tree: RNode, W: number, H: number | undefined, state: PageState, ctx: RenderContext): number {
    tree.x = 0;
    tree.y = 0;
    tree.rot = 0;
    tree.w = W;
    if (H !== undefined) {
      tree.h = H;
      this.layoutContent(tree, W, H, state, ctx);
      return H;
    }
    // auto length: measure content height with undefined height
    const Y = this.Y;
    const yn = this.buildYoga(tree, state, ctx, true);
    yn.setWidth(W);
    yn.calculateLayout(W, undefined, Y.Direction.LTR);
    const h = yn.getComputedHeight();
    yn.freeRecursive();
    this.clearYoga(tree);
    return h;
  }

  /** Lays out the content of a node whose box (w,h) is known. */
  private layoutContent(r: RNode, w: number, h: number, state: PageState, ctx: RenderContext) {
    const swap = r.rot === 90 || r.rot === 270;
    r.cw = swap ? h : w;
    r.ch = swap ? w : h;
    const n = r.node;
    if (n.type !== "frame") return;
    if (n.layout.mode === "absolute") {
      const pad = sides(n.padding);
      const bw = n.border?.widthMm ?? 0;
      const ix = pad[3] + bw;
      const iy = pad[0] + bw;
      const iw = Math.max(0, r.cw - pad[1] - pad[3] - 2 * bw);
      const ih = Math.max(0, r.ch - pad[0] - pad[2] - 2 * bw);
      for (const c of r.children) {
        const b = c.node.box ?? { x: 0, y: 0, width: "100%", height: "100%" };
        const cw = len(b.width, iw);
        const chh = len(b.height, ih);
        let x = len(b.x, iw);
        let y = len(b.y, ih);
        if (b.anchorX === "center") x = iw / 2 + x - cw / 2;
        else if (b.anchorX === "right") x = iw - x - cw;
        if (b.anchorY === "middle") y = ih / 2 + y - chh / 2;
        else if (b.anchorY === "bottom") y = ih - y - chh;
        c.x = ix + x;
        c.y = iy + y;
        c.w = cw;
        c.h = chh;
        c.rot = normRot(c.node.rotation ?? 0);
        this.layoutContent(c, cw, chh, state, ctx);
      }
      return;
    }
    // flow
    const Y = this.Y;
    const yn = this.buildYoga(r, state, ctx, false);
    yn.setWidth(r.cw);
    yn.setHeight(r.ch);
    yn.calculateLayout(r.cw, r.ch, Y.Direction.LTR);
    this.readYoga(r, state, ctx);
    yn.freeRecursive();
    this.clearYoga(r);
  }

  private clearYoga(r: RNode) {
    r.yoga = undefined;
    for (const c of r.children) this.clearYoga(c);
  }

  private readYoga(r: RNode, state: PageState, ctx: RenderContext) {
    for (const c of r.children) {
      const l = c.yoga!.getComputedLayout();
      c.x = l.left;
      c.y = l.top;
      c.w = l.width;
      c.h = l.height;
      const n = c.node;
      if (n.type === "frame" && (n.layout.mode === "absolute" || c.rot !== 0)) {
        this.layoutContent(c, c.w, c.h, state, ctx);
      } else if (n.type === "frame") {
        const swap = c.rot === 90 || c.rot === 270;
        c.cw = swap ? c.h : c.w;
        c.ch = swap ? c.w : c.h;
        this.readYoga(c, state, ctx);
      } else {
        const swap = c.rot === 90 || c.rot === 270;
        c.cw = swap ? c.h : c.w;
        c.ch = swap ? c.w : c.h;
      }
    }
  }

  private buildYoga(r: RNode, state: PageState, ctx: RenderContext, isRootAuto: boolean): YNode {
    const Y = this.Y;
    const yn = Y.default.Node.create(this.yogaConfig);
    r.yoga = yn;
    const n = r.node;
    if (n.type === "frame") {
      const fl = n.layout;
      const pad = sides(n.padding);
      const bw = n.border?.widthMm ?? 0;
      yn.setPadding(Y.Edge.Top, pad[0] + bw);
      yn.setPadding(Y.Edge.Right, pad[1] + bw);
      yn.setPadding(Y.Edge.Bottom, pad[2] + bw);
      yn.setPadding(Y.Edge.Left, pad[3] + bw);
      if (fl.mode === "flow") {
        yn.setFlexDirection(fl.direction === "row" ? Y.FlexDirection.Row : Y.FlexDirection.Column);
        yn.setGap(Y.Gutter.All, fl.gap ?? 0);
        yn.setJustifyContent(
          ({ start: Y.Justify.FlexStart, center: Y.Justify.Center, end: Y.Justify.FlexEnd, "space-between": Y.Justify.SpaceBetween, "space-around": Y.Justify.SpaceAround, "space-evenly": Y.Justify.SpaceEvenly } as const)[fl.justify ?? "start"],
        );
        yn.setAlignItems(({ start: Y.Align.FlexStart, center: Y.Align.Center, end: Y.Align.FlexEnd, stretch: Y.Align.Stretch } as const)[fl.align ?? "stretch"]);
        yn.setFlexWrap(fl.wrap ? Y.Wrap.Wrap : Y.Wrap.NoWrap);
        r.children.forEach((c, i) => {
          const cy = this.buildChildYoga(c, state, ctx);
          yn.insertChild(cy, i);
        });
      }
    } else {
      this.setMeasure(r, yn, ctx);
    }
    return yn;
  }

  private buildChildYoga(c: RNode, state: PageState, ctx: RenderContext): YNode {
    const Y = this.Y;
    const n = c.node;
    let yn: YNode;
    if (n.type === "frame" && n.layout.mode === "flow" && c.rot === 0) {
      yn = this.buildYoga(c, state, ctx, false);
    } else {
      yn = Y.default.Node.create(this.yogaConfig);
      c.yoga = yn;
      if (n.type !== "frame") this.setMeasure(c, yn, ctx);
    }
    const f = n.flex ?? {};
    yn.setFlexGrow(f.grow ?? 0);
    yn.setFlexShrink(f.shrink ?? 1);
    setLen(yn, "FlexBasis", f.basis ?? "auto");
    if (f.minWidth !== undefined) setLen(yn, "MinWidth", f.minWidth);
    if (f.maxWidth !== undefined) setLen(yn, "MaxWidth", f.maxWidth);
    if (f.minHeight !== undefined) setLen(yn, "MinHeight", f.minHeight);
    if (f.maxHeight !== undefined) setLen(yn, "MaxHeight", f.maxHeight);
    if (f.alignSelf && f.alignSelf !== "auto")
      yn.setAlignSelf(({ start: Y.Align.FlexStart, center: Y.Align.Center, end: Y.Align.FlexEnd, stretch: Y.Align.Stretch } as const)[f.alignSelf]);
    const ar = f.aspectRatio ?? (n.type === "barcode" && isSquare(n.symbology) ? 1 : undefined);
    if (ar !== undefined) yn.setAspectRatio(c.rot === 90 || c.rot === 270 ? 1 / ar : ar);
    if (f.margin !== undefined) {
      const m = sides(f.margin);
      yn.setMargin(Y.Edge.Top, m[0]);
      yn.setMargin(Y.Edge.Right, m[1]);
      yn.setMargin(Y.Edge.Bottom, m[2]);
      yn.setMargin(Y.Edge.Left, m[3]);
    }
    return yn;
  }

  private setMeasure(r: RNode, yn: YNode, ctx: RenderContext) {
    const Y = this.Y;
    const n = r.node;
    const swap = r.rot === 90 || r.rot === 270;
    const dotMm = 25.4 / ctx.dpi;
    let measureContent: ((w: number, wMode: number) => { width: number; height: number }) | null = null;
    if (n.type === "text") {
      const spec = r.textSpec!;
      const fit = n.fit ?? { mode: "shrink" };
      const nominal = fit.mode === "grow" || fit.mode === "both" ? (fit.mode === "both" ? (fit.minSizeMm ?? 1.5) : (n.style?.sizeMm ?? DEFAULT_SIZE_MM)) : (n.style?.sizeMm ?? DEFAULT_SIZE_MM);
      measureContent = (w, wMode) => {
        const unconstrained = this.measure(spec, nominal, Infinity);
        if (wMode === Y.MeasureMode.Undefined || unconstrained.maxIntrinsic <= w) {
          return { width: Math.min(unconstrained.longest, wMode === Y.MeasureMode.Undefined ? Infinity : w), height: unconstrained.height };
        }
        const m = this.measure(spec, nominal, w);
        return { width: Math.min(w, m.longest), height: m.height };
      };
    } else if (n.type === "barcode") {
      const enc = r.barcode?.enc;
      const qz = n.quietZoneModules ?? DEFAULT_QUIET_ZONE[n.symbology];
      const mmd = n.minModuleDots ?? 2;
      measureContent = () => {
        if (!enc) return { width: 10, height: 10 };
        if (enc.kind === "2d") return { width: (enc.cols + 2 * qz) * mmd * dotMm, height: (enc.rows * enc.rowHeight + 2 * qz) * mmd * dotMm };
        return { width: (enc.modules + 2 * qz) * mmd * dotMm, height: 8 };
      };
    } else if (n.type === "image") {
      const img = r.image?.key ? this.images.get(r.image.key) : null;
      measureContent = () => (img ? { width: img.width * dotMm, height: img.height * dotMm } : { width: 0, height: 0 });
    } else if (n.type === "line") {
      measureContent = () => (n.direction === "horizontal" ? { width: 0, height: n.widthMm } : n.direction === "vertical" ? { width: n.widthMm, height: 0 } : { width: 0, height: 0 });
    } else {
      measureContent = () => ({ width: 0, height: 0 });
    }
    const mc = measureContent;
    yn.setMeasureFunc((width, widthMode, height, heightMode) => {
      let res: { width: number; height: number };
      if (swap) {
        const s = mc(height, heightMode);
        res = { width: s.height, height: s.width };
      } else res = mc(width, widthMode);
      if (widthMode === Y.MeasureMode.Exactly) res.width = width;
      else if (widthMode === Y.MeasureMode.AtMost) res.width = Math.min(res.width, width);
      if (heightMode === Y.MeasureMode.Exactly) res.height = height;
      else if (heightMode === Y.MeasureMode.AtMost) res.height = Math.min(res.height, height);
      return res;
    });
  }

  private collectEntries(r: RNode, pageId: string, ox: number, oy: number, state: PageState, ctx: RenderContext) {
    const x = ox + r.x;
    const y = oy + r.y;
    const n = r.node;
    if (n.type === "text" && r.textSpec) {
      const pad = 0;
      const fit = this.fitText(r, Math.max(0.01, r.cw - pad), Math.max(0.01, r.ch), state);
      r.appliedSizeMm = fit.sizeMm;
      const m = this.measure(r.textSpec, fit.sizeMm, r.cw);
      r.lines = m.lines;
      if (fit.overflow) state.diags.push({ severity: "warning", code: "text_overflow", message: `Text passt nicht in die Box ("${truncate(r.text ?? "", 30)}")`, nodeId: n.id, pageId });
      const runScale = Math.min(...r.textSpec.runs.map((x) => x.scale));
      if (fit.sizeMm * runScale * CAP_HEIGHT_RATIO * ctx.size.scale < 1.2 - 1e-9) {
        state.diags.push({ severity: "warning", code: "text_small", message: `Schrift sehr klein (Versalhöhe ${(fit.sizeMm * runScale * CAP_HEIGHT_RATIO * ctx.size.scale).toFixed(2)} mm < 1,2 mm)`, nodeId: n.id, pageId });
      }
    }
    state.entries.push({
      nodeId: n.id,
      pageId,
      xMm: round3(x),
      yMm: round3(y),
      widthMm: round3(r.w),
      heightMm: round3(r.h),
      rotation: r.rot,
      visible: true,
      resolvedText: r.text,
      appliedFontSizeMm: r.appliedSizeMm,
      lines: r.lines,
      ...(n.type === "line" && n.role === "cut" ? { role: "cut" as const } : {}),
    });
    const cf = (n as unknown as Record<string, unknown>)["x-cableFlag"] as { faceAId: string; faceBId: string; axis: string } | undefined;
    if (cf) {
      const face = r.children[0];
      if (face) {
        const faceLen = cf.axis === "horizontal" ? face.w : face.h;
        if (faceLen < 6 - 1e-6) state.diags.push({ severity: "error", code: "cable_flag_too_short", message: `Fahnenfläche nur ${faceLen.toFixed(1)} mm (< 6 mm)`, nodeId: n.id, pageId, details: { faceMm: round3(faceLen) } });
      }
    }
    const pad = n.type === "frame" ? 0 : 0;
    void pad;
    for (const c of r.children) this.collectEntries(c, pageId, x, y, state, ctx);
  }

  private freeTree(_r: RNode) {
    // yoga nodes are already freed after each layout pass
  }

  // ---------------------------------------------------------------------------------------------
  // Drawing

  private drawPage(p: { tree: RNode; widthMm: number; heightMm: number; pageId: string }, ctx: RenderContext, evalCtx: EvalContext, diags: Diagnostic[]) {
    const ck = this.ck;
    const k = ctx.dpi / 25.4;
    const size = ctx.size;
    const outWmm = size.autoLength ? size.outputWidthMm : size.outputWidthMm;
    const outHmm = size.autoLength ? p.heightMm : size.outputHeightMm;
    const width = Math.max(1, Math.round(outWmm * k));
    const height = Math.max(1, Math.round(outHmm * k));
    const surface = ck.MakeSurface(width, height);
    if (!surface) throw new Error("CanvasKit surface creation failed");
    const canvas = surface.getCanvas();
    this.currentCanvas = canvas;
    canvas.clear(ck.WHITE);
    const ks = k * size.scale;
    const Lw = Math.round(p.widthMm * ks);
    const Lh = Math.round(p.heightMm * ks);
    const ox = Math.round(size.offsetMm.x * k);
    const oy = Math.round(size.offsetMm.y * k);
    canvas.save();
    canvas.translate(ox, oy);
    switch (size.rotation) {
      case 90:
        canvas.translate(Lh, 0);
        canvas.rotate(90, 0, 0);
        break;
      case 180:
        canvas.translate(Lw, Lh);
        canvas.rotate(180, 0, 0);
        break;
      case 270:
        canvas.translate(0, Lw);
        canvas.rotate(270, 0, 0);
        break;
    }
    canvas.clipRect(ck.LTRBRect(0, 0, Lw, Lh), ck.ClipOp.Intersect, false);
    const dc: DrawCtx = { canvas, k: ks, diags, pageId: p.pageId, evalCtx, ctx };
    this.drawNode(p.tree, dc);
    canvas.restore();
    const rgba = canvas.readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    surface.delete();
    return { rgba: new Uint8Array(rgba), width, height };
  }

  private pageTransform(bm: MonoBitmap, ctx: RenderContext, diags: Diagnostic[], pageId: string): MonoBitmap {
    return outputTransform(bm, ctx, diags, pageId);
  }

  /** Box in dots relative to the current frame: edges rounded individually. */
  private dots(r: RNode, k: number) {
    const x0 = Math.round(r.x * k);
    const y0 = Math.round(r.y * k);
    const x1 = Math.round((r.x + r.w) * k);
    const y1 = Math.round((r.y + r.h) * k);
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
  }

  private drawNode(r: RNode, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas, k } = dc;
    const b = this.dots(r, k);
    canvas.save();
    // establish the node's local frame: origin = top-left of content, size = (cw, ch) in dots
    let cwD = b.w;
    let chD = b.h;
    const rot = r.rot;
    if (rot === 0) canvas.translate(b.x0, b.y0);
    else if (rot === 90) {
      canvas.translate(b.x1, b.y0);
      canvas.rotate(90, 0, 0);
      cwD = b.h;
      chD = b.w;
    } else if (rot === 180) {
      canvas.translate(b.x1, b.y1);
      canvas.rotate(180, 0, 0);
    } else if (rot === 270) {
      canvas.translate(b.x0, b.y1);
      canvas.rotate(270, 0, 0);
      cwD = b.h;
      chD = b.w;
    } else {
      canvas.translate((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
      canvas.rotate(rot, 0, 0);
      canvas.translate(-b.w / 2, -b.h / 2);
    }
    const invert = r.node.invert === true;
    if (invert) {
      const paint = new ck.Paint();
      paint.setColorFilter(ck.ColorFilter.MakeMatrix([-1, 0, 0, 0, 1, 0, -1, 0, 0, 1, 0, 0, -1, 0, 1, 0, 0, 0, 1, 0]));
      canvas.saveLayer(paint, ck.LTRBRect(0, 0, cwD, chD));
      paint.delete();
      const white = this.fillPaint(false, false);
      canvas.drawRect(ck.LTRBRect(0, 0, cwD, chD), white);
      white.delete();
    }
    // node coordinates below are relative to its content frame; mm scale k
    const local: LocalBox = { w: cwD, h: chD, wMm: r.cw, hMm: r.ch };
    try {
      switch (r.node.type) {
        case "frame":
          this.drawFrame(r, r.node, local, dc);
          break;
        case "text":
          this.drawText(r, r.node, local, dc);
          break;
        case "barcode":
          this.drawBarcode(r, r.node, local, dc);
          break;
        case "image":
          this.drawImage(r, r.node, local, dc);
          break;
        case "shape":
          this.drawShape(r.node, local, dc);
          break;
        case "line":
          this.drawLine(r.node, local, dc);
          break;
        case "path":
          this.drawPath(r.node, local, dc);
          break;
        case "table":
          this.drawTable(r, r.node, local, dc);
          break;
      }
    } finally {
      if (invert) canvas.restore();
      canvas.restore();
    }
  }

  private fillPaint(black: boolean, aa: boolean): Paint {
    const p = new this.ck.Paint();
    p.setColor(black ? this.ck.BLACK : this.ck.WHITE);
    p.setStyle(this.ck.PaintStyle.Fill);
    p.setAntiAlias(aa);
    return p;
  }

  private strokePaint(widthDots: number, dash: [number, number] | undefined, k: number, aa = true, cap: "butt" | "round" = "butt"): Paint {
    const ck = this.ck;
    const p = new ck.Paint();
    p.setColor(ck.BLACK);
    p.setStyle(ck.PaintStyle.Stroke);
    p.setStrokeWidth(widthDots);
    p.setAntiAlias(aa);
    p.setStrokeCap(cap === "round" ? ck.StrokeCap.Round : ck.StrokeCap.Butt);
    if (dash) {
      const pe = ck.PathEffect.MakeDash([Math.max(1, dash[0] * k), Math.max(1, dash[1] * k)], 0);
      if (pe) p.setPathEffect(pe);
    }
    return p;
  }

  private drawFrame(r: RNode, n: FrameNode, box: LocalBox, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas, k } = dc;
    const radius = (n.border?.radiusMm ?? 0) * k;
    const rect = ck.LTRBRect(0, 0, box.w, box.h);
    canvas.save();
    if (n.fill && n.fill !== "none") {
      const p = this.fillPaint(n.fill === "black", radius > 0);
      if (radius > 0) canvas.drawRRect(ck.RRectXY(rect, radius, radius), p);
      else canvas.drawRect(rect, p);
      p.delete();
    }
    if (n.clip ?? true) {
      if (radius > 0) canvas.clipRRect(ck.RRectXY(rect, radius, radius), ck.ClipOp.Intersect, true);
      else canvas.clipRect(rect, ck.ClipOp.Intersect, false);
    }
    // children: positions in mm relative to this frame's content origin → dots via rounding in drawNode
    for (const c of r.children) this.drawNode(c, dc);
    // dividers
    if (n.layout.mode === "flow" && n.layout.dividers && r.children.length > 1) {
      const dv = n.layout.dividers;
      const dvDash = dv.dash ?? (dv.role === "cut" ? CUT_DASH : undefined);
      const t = Math.max(1, Math.round(dv.widthMm * k));
      const inset = dv.insetMm ?? 0;
      const pad = sides(n.padding);
      const bw = n.border?.widthMm ?? 0;
      const p = this.fillPaint(true, false);
      for (let i = 1; i < r.children.length; i++) {
        const a = r.children[i - 1]!;
        const c = r.children[i]!;
        if (n.layout.direction === "row") {
          const mid = (a.x + a.w + c.x) / 2;
          const x0 = Math.round(mid * k - t / 2);
          const y0 = Math.round((pad[0] + bw + inset) * k);
          const y1 = Math.round((r.ch - pad[2] - bw - inset) * k);
          this.dashedRect(x0, y0, x0 + t, y1, dvDash, k, true, p);
        } else {
          const mid = (a.y + a.h + c.y) / 2;
          const y0 = Math.round(mid * k - t / 2);
          const x0 = Math.round((pad[3] + bw + inset) * k);
          const x1 = Math.round((r.cw - pad[1] - bw - inset) * k);
          this.dashedRect(x0, y0, x1, y0 + t, dvDash, k, false, p);
        }
      }
      p.delete();
    }
    canvas.restore();
    if (n.border) {
      const t = Math.max(1, Math.round(n.border.widthMm * k));
      const sidesSel = n.border.sides ?? ["top", "right", "bottom", "left"];
      if (radius > 0 && sidesSel.length === 4) {
        const p = this.strokePaint(t, n.border.dash, k, true);
        canvas.drawRRect(ck.RRectXY(ck.LTRBRect(t / 2, t / 2, box.w - t / 2, box.h - t / 2), Math.max(0, radius - t / 2), Math.max(0, radius - t / 2)), p);
        p.delete();
      } else {
        const p = this.fillPaint(true, false);
        if (sidesSel.includes("top")) this.dashedRect(0, 0, box.w, t, n.border.dash, k, false, p);
        if (sidesSel.includes("bottom")) this.dashedRect(0, box.h - t, box.w, box.h, n.border.dash, k, false, p);
        if (sidesSel.includes("left")) this.dashedRect(0, 0, t, box.h, n.border.dash, k, true, p);
        if (sidesSel.includes("right")) this.dashedRect(box.w - t, 0, box.w, box.h, n.border.dash, k, true, p);
        p.delete();
      }
    }
  }

  /** Axis-aligned (optionally dashed) rectangle on the dot grid, no antialiasing. */
  private dashedRect(x0: number, y0: number, x1: number, y1: number, dash: [number, number] | undefined, k: number, vertical: boolean, p: Paint) {
    const ck = this.ck;
    if (!dash) {
      this.canvasOf().drawRect(ck.LTRBRect(x0, y0, x1, y1), p);
      return;
    }
    const on = Math.max(1, Math.round(dash[0] * k));
    const off = Math.max(1, Math.round(dash[1] * k));
    const len = vertical ? y1 - y0 : x1 - x0;
    for (let s = 0; s < len; s += on + off) {
      const e = Math.min(len, s + on);
      if (vertical) this.canvasOf().drawRect(ck.LTRBRect(x0, y0 + s, x1, y0 + e), p);
      else this.canvasOf().drawRect(ck.LTRBRect(x0 + s, y0, x0 + e, y1), p);
    }
  }

  private currentCanvas: Canvas | null = null;
  private canvasOf(): Canvas {
    return this.currentCanvas!;
  }

  private drawText(r: RNode, n: TextNode, box: LocalBox, dc: DrawCtx) {
    const { canvas, k } = dc;
    this.currentCanvas = canvas;
    const spec = r.textSpec!;
    const size = r.appliedSizeMm ?? n.style?.sizeMm ?? DEFAULT_SIZE_MM;
    // lay out with the exact layout width used by the fit algorithm (the dot box may be up to 1 dot smaller)
    const wMm = Math.max(box.w / k, r.cw);
    const hMm = Math.max(box.h / k, r.ch);
    const overflowMode = n.overflow ?? "ellipsis";
    let maxLines = n.maxLines;
    let p = this.buildParagraph(spec, size, { maxLines, ellipsis: overflowMode === "ellipsis" && maxLines !== undefined });
    const layoutW = spec.wrap === "none" ? 1e7 : Math.max(1, wMm * TU);
    p.layout(layoutW);
    if (p.getHeight() / TU > hMm + 1e-6) {
      // shorten to the lines that fit (spec 4.4: ellipsis on the last visible line)
      const metrics = p.getLineMetrics();
      let fit = 0;
      for (const m of metrics) {
        if ((m.baseline + m.descent) / TU <= hMm + 1e-6) fit++;
        else break;
      }
      fit = Math.max(1, fit);
      if (maxLines === undefined || fit < maxLines) {
        maxLines = fit;
        p.delete();
        p = this.buildParagraph(spec, size, { maxLines, ellipsis: overflowMode === "ellipsis" });
        p.layout(layoutW);
      }
    }
    const ph = p.getHeight() / TU;
    const alignV = n.alignV ?? "middle";
    const dyMm = alignV === "top" ? 0 : alignV === "bottom" ? hMm - ph : (hMm - ph) / 2;
    let dxMm = 0;
    if (spec.wrap === "none") {
      const longest = p.getLongestLine() / TU;
      const a = spec.alignH;
      // paragraph laid out on a huge width: re-anchor per alignment
      p.delete();
      p = this.buildParagraph(spec, size, { maxLines, ellipsis: false, alignOverride: a === "justify" ? "left" : a });
      p.layout(Math.max(longest, wMm) * TU + 1);
      dxMm = a === "center" ? (wMm - Math.max(longest, wMm)) / 2 : a === "right" ? wMm - Math.max(longest, wMm) : 0;
    }
    canvas.save();
    canvas.clipRect(this.ck.LTRBRect(0, 0, box.w, box.h), this.ck.ClipOp.Intersect, false);
    canvas.scale(k / TU, k / TU);
    canvas.drawParagraph(p, dxMm * TU, dyMm * TU);
    canvas.restore();
    p.delete();
  }

  private drawBarcode(r: RNode, n: BarcodeNode, box: LocalBox, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas, k } = dc;
    const enc = r.barcode?.enc;
    if (!enc) return;
    const qz = n.quietZoneModules ?? DEFAULT_QUIET_ZONE[n.symbology];
    const minMod = n.minModuleDots ?? 2;
    const p = this.fillPaint(true, false);
    const W = box.w;
    const H = box.h;
    const alignX = (content: number) => (n.alignH ?? "center") === "left" ? 0 : (n.alignH ?? "center") === "right" ? W - content : Math.round((W - content) / 2);
    const alignY = (content: number, avail: number) => (n.alignV ?? "middle") === "top" ? 0 : (n.alignV ?? "middle") === "bottom" ? avail - content : Math.round((avail - content) / 2);
    let m: number;
    if (enc.kind === "2d") {
      const cols = enc.cols + 2 * qz;
      const rows = enc.rows * enc.rowHeight + 2 * qz;
      m = Math.floor(Math.min(W / cols, H / rows));
      if (m >= 1) {
        const x0 = alignX(cols * m) + qz * m;
        const y0 = alignY(rows * m, H) + qz * m;
        for (let y = 0; y < enc.rows; y++) {
          let runStart = -1;
          for (let x = 0; x <= enc.cols; x++) {
            const on = x < enc.cols && enc.pixs[y * enc.cols + x] === 1;
            if (on && runStart < 0) runStart = x;
            if (!on && runStart >= 0) {
              canvas.drawRect(ck.LTRBRect(x0 + runStart * m, y0 + y * enc.rowHeight * m, x0 + x * m, y0 + (y + 1) * enc.rowHeight * m), p);
              runStart = -1;
            }
          }
        }
      }
    } else {
      const showText = n.humanReadable ?? true;
      const textH = showText ? Math.round((n.humanReadableStyle?.sizeMm ?? 2.2) * k) : 0;
      const modules = enc.modules + 2 * qz;
      m = Math.floor(W / modules);
      const barH = Math.max(0, H - textH);
      if (m >= 1 && barH > 0) {
        let x = alignX(modules * m) + qz * m;
        const x0 = x;
        enc.runs.forEach((run, i) => {
          if (i % 2 === 0) canvas.drawRect(ck.LTRBRect(x, 0, x + run * m, barH), p);
          x += run * m;
        });
        if (showText && textH > 0) {
          const spec: TextSpec = {
            runs: [{ text: enc.text, ...this.aliasChain({ ...DEFAULT_FONT, ...(n.humanReadableStyle?.font ?? {}) }), underline: false, strike: false, scale: 1 }],
            lineHeight: 1,
            letterSpacingMm: 0,
            alignH: "center",
            wrap: "none",
          };
          const sizeMm = (textH / k) * 0.85;
          const para = this.buildParagraph(spec, sizeMm, { alignOverride: "left" });
          para.layout(1e7);
          const tw = (para.getLongestLine() / TU) * k;
          const cx = x0 + (x - x0) / 2;
          canvas.save();
          canvas.translate(cx - tw / 2, barH);
          canvas.scale(k / TU, k / TU);
          canvas.drawParagraph(para, 0, 0);
          canvas.restore();
          para.delete();
        }
      }
    }
    p.delete();
    if (m < 1) dc.diags.push({ severity: "error", code: "barcode_unreadable", message: "Barcode passt nicht: Modul < 1 Dot", nodeId: n.id, pageId: dc.pageId });
    else if (m < minMod) dc.diags.push({ severity: "warning", code: "barcode_module_too_small", message: `Barcode-Modul ${m} Dot(s) < Minimum ${minMod}`, nodeId: n.id, pageId: dc.pageId, details: { moduleDots: m, moduleMm: round3(m / k) } });
  }

  private drawImage(r: RNode, n: ImageNode, box: LocalBox, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas } = dc;
    const key = r.image?.key;
    const img = key ? this.images.get(key) : undefined;
    if (!img) {
      dc.diags.push({ severity: "error", code: "image_missing", message: "Bild konnte nicht geladen werden", nodeId: n.id, pageId: dc.pageId });
      return;
    }
    const W = box.w;
    const H = box.h;
    if (W <= 0 || H <= 0) return;
    const fit = n.fit ?? "contain";
    let tw: number;
    let th: number;
    if (fit === "fill") {
      tw = W;
      th = H;
    } else if (fit === "none") {
      tw = img.width;
      th = img.height;
    } else {
      const s = fit === "contain" ? Math.min(W / img.width, H / img.height) : Math.max(W / img.width, H / img.height);
      tw = Math.max(1, Math.round(img.width * s));
      th = Math.max(1, Math.round(img.height * s));
    }
    if (tw / img.width > 2 || th / img.height > 2) dc.diags.push({ severity: "info", code: "image_upscaled", message: "Bild wird mehr als 2× vergrößert", nodeId: n.id, pageId: dc.pageId });
    const ah = n.alignH ?? "center";
    const av = n.alignV ?? "middle";
    const x = ah === "left" ? 0 : ah === "right" ? W - tw : Math.round((W - tw) / 2);
    const y = av === "top" ? 0 : av === "bottom" ? H - th : Math.round((H - th) / 2);
    const tone = { dither: n.dither ?? "atkinson", threshold: n.threshold ?? 128, brightness: n.brightness ?? 0, contrast: n.contrast ?? 0, invert: n.invertImage ?? false } as const;
    const cacheKey = `${key}|${tw}x${th}|${JSON.stringify(tone)}`;
    let bits = this.ditherCache.get(cacheKey);
    if (!bits) {
      const scaled = this.scaleImage(img, tw, th);
      bits = ditherLuma(rgbaToLuma(scaled, false), tw, th, tone);
      this.ditherCache.set(cacheKey, bits);
    }
    const rgba = new Uint8Array(tw * th * 4);
    for (let i = 0; i < bits.length; i++) {
      const v = bits[i] ? 0 : 255;
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = 255;
    }
    const skImg = ck.MakeImage({ width: tw, height: th, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Unpremul, colorSpace: ck.ColorSpace.SRGB }, rgba, tw * 4);
    if (!skImg) return;
    canvas.save();
    canvas.clipRect(ck.LTRBRect(0, 0, W, H), ck.ClipOp.Intersect, false);
    canvas.drawImageOptions(skImg, x, y, ck.FilterMode.Nearest, ck.MipmapMode.None, null);
    canvas.restore();
    skImg.delete();
  }

  /** High quality scaling (mipmaps + cubic) to the target size in dots; returns premultiplied-over-white RGBA. */
  private scaleImage(img: LoadedImage, tw: number, th: number): Uint8Array {
    const ck = this.ck;
    const src = ck.MakeImage({ width: img.width, height: img.height, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Unpremul, colorSpace: ck.ColorSpace.SRGB }, img.rgba, img.width * 4)!;
    const surface = ck.MakeSurface(tw, th)!;
    const c = surface.getCanvas();
    c.clear(ck.WHITE);
    const paint = new ck.Paint();
    const down = tw < img.width || th < img.height;
    if (down) {
      const withMips = src.makeCopyWithDefaultMipmaps();
      c.drawImageRectOptions(withMips, ck.XYWHRect(0, 0, img.width, img.height), ck.XYWHRect(0, 0, tw, th), ck.FilterMode.Linear, ck.MipmapMode.Linear, paint);
      withMips.delete();
    } else {
      c.drawImageRectCubic(src, ck.XYWHRect(0, 0, img.width, img.height), ck.XYWHRect(0, 0, tw, th), 1 / 3, 1 / 3, paint);
    }
    paint.delete();
    const out = c.readPixels(0, 0, { width: tw, height: th, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Premul, colorSpace: ck.ColorSpace.SRGB }) as Uint8Array;
    surface.delete();
    src.delete();
    return new Uint8Array(out);
  }

  private drawShape(n: Extract<LabelNode, { type: "shape" }>, box: LocalBox, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas, k } = dc;
    const r = (n.radiusMm ?? 0) * k;
    const rect = ck.LTRBRect(0, 0, box.w, box.h);
    if (n.fill && n.fill !== "none") {
      const p = this.fillPaint(n.fill === "black", n.shape === "ellipse" || r > 0);
      if (n.shape === "ellipse") canvas.drawOval(rect, p);
      else if (r > 0) canvas.drawRRect(ck.RRectXY(rect, r, r), p);
      else canvas.drawRect(rect, p);
      p.delete();
    }
    if (n.stroke) {
      const t = Math.max(1, Math.round(n.stroke.widthMm * k));
      if (n.shape === "rect" && r === 0) {
        this.currentCanvas = canvas;
        const p = this.fillPaint(true, false);
        this.dashedRect(0, 0, box.w, t, n.stroke.dash, k, false, p);
        this.dashedRect(0, box.h - t, box.w, box.h, n.stroke.dash, k, false, p);
        this.dashedRect(0, 0, t, box.h, n.stroke.dash, k, true, p);
        this.dashedRect(box.w - t, 0, box.w, box.h, n.stroke.dash, k, true, p);
        p.delete();
      } else {
        const p = this.strokePaint(t, n.stroke.dash, k, true);
        const inset = ck.LTRBRect(t / 2, t / 2, box.w - t / 2, box.h - t / 2);
        if (n.shape === "ellipse") canvas.drawOval(inset, p);
        else canvas.drawRRect(ck.RRectXY(inset, Math.max(0, r - t / 2), Math.max(0, r - t / 2)), p);
        p.delete();
      }
    }
  }

  private drawLine(n: Extract<LabelNode, { type: "line" }>, box: LocalBox, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas, k } = dc;
    const t = Math.max(1, Math.round(n.widthMm * k));
    this.currentCanvas = canvas;
    const dash = n.dash ?? (n.role === "cut" ? CUT_DASH : undefined);
    if (n.direction === "horizontal") {
      const y0 = Math.round(box.h / 2 - t / 2);
      const p = this.fillPaint(true, false);
      this.dashedRect(0, y0, box.w, y0 + t, dash, k, false, p);
      p.delete();
    } else if (n.direction === "vertical") {
      const x0 = Math.round(box.w / 2 - t / 2);
      const p = this.fillPaint(true, false);
      this.dashedRect(x0, 0, x0 + t, box.h, dash, k, true, p);
      p.delete();
    } else {
      const p = this.strokePaint(t, dash, k, true, n.cap ?? "butt");
      if (n.direction === "diagonal-down") canvas.drawLine(0, 0, box.w, box.h, p);
      else canvas.drawLine(0, box.h, box.w, 0, p);
      p.delete();
    }
  }

  private drawPath(n: Extract<LabelNode, { type: "path" }>, box: LocalBox, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas, k } = dc;
    const path = ck.Path.MakeFromSVGString(n.d);
    if (!path) {
      dc.diags.push({ severity: "error", code: "path_invalid", message: "SVG-Pfad ungültig", nodeId: n.id, pageId: dc.pageId });
      return;
    }
    path.setFillType(n.fillRule === "evenodd" ? ck.FillType.EvenOdd : ck.FillType.Winding);
    const [vx, vy, vw, vh] = n.viewBox;
    let sx = box.w / vw;
    let sy = box.h / vh;
    let tx = 0;
    let ty = 0;
    if (n.preserveAspect ?? true) {
      const s = Math.min(sx, sy);
      tx = (box.w - vw * s) / 2;
      ty = (box.h - vh * s) / 2;
      sx = sy = s;
    }
    canvas.save();
    canvas.translate(tx - vx * sx, ty - vy * sy);
    canvas.scale(sx, sy);
    const fill = n.fill ?? (n.stroke ? "none" : "black");
    if (fill !== "none") {
      const p = this.fillPaint(fill === "black", true);
      canvas.drawPath(path, p);
      p.delete();
    }
    if (n.stroke) {
      const unit = Math.sqrt(sx * sy);
      const p = this.strokePaint((n.stroke.widthMm * k) / unit, n.stroke.dash, k / unit, true);
      canvas.drawPath(path, p);
      p.delete();
    }
    canvas.restore();
    path.delete();
  }

  private drawTable(r: RNode, n: TableNode, box: LocalBox, dc: DrawCtx) {
    const ck = this.ck;
    const { canvas, k } = dc;
    this.currentCanvas = canvas;
    const rows = r.rows ?? [];
    const hasHeader = n.columns.some((c) => c.header !== undefined);
    const allRows = hasHeader ? [n.columns.map((c) => c.header ?? ""), ...rows] : rows;
    if (!allRows.length) return;
    const wMm = box.w / k;
    const hMm = box.h / k;
    const pad = n.cellPaddingMm ?? 0.5;
    const total = n.columns.reduce((a, c) => a + c.weight, 0);
    const colW = n.columns.map((c) => (c.weight / total) * wMm);
    const lh = n.style?.lineHeight ?? DEFAULT_LINE_HEIGHT;
    const base: FontRef = { ...DEFAULT_FONT, ...(n.style?.font ?? {}) };
    const specOf = (text: string, header: boolean, align: TextSpec["alignH"]): TextSpec => {
      const chain = this.aliasChain(header ? { ...base, weight: 700 } : base, dc.diags, n.id);
      return { runs: [{ text, aliases: chain.aliases, weight: chain.weight, italic: chain.italic, underline: false, strike: false, scale: 1 }], lineHeight: lh, letterSpacingMm: 0, alignH: align, wrap: "none" };
    };
    const fitsAt = (s: number) => {
      const rowH = s * lh + 2 * pad;
      if (rowH * allRows.length > hMm + 1e-6) return false;
      return allRows.every((row, ri) => row.every((cell, ci) => ci >= colW.length || this.measure(specOf(cell, hasHeader && ri === 0, "left"), s, Infinity).longest <= colW[ci]! - 2 * pad + 1e-6));
    };
    const nominal = n.style?.sizeMm ?? 3;
    const min = n.minSizeMm ?? 1.5;
    let size = nominal;
    if (!fitsAt(size)) {
      let lo = min;
      let hi = nominal;
      if (!fitsAt(lo)) size = lo;
      else {
        for (let i = 0; i < 14 && hi - lo > 0.05; i++) {
          const mid = (lo + hi) / 2;
          if (fitsAt(mid)) lo = mid;
          else hi = mid;
        }
        size = round3(Math.floor(lo / 0.05) * 0.05);
      }
      if (!fitsAt(size)) dc.diags.push({ severity: "warning", code: "text_overflow", message: "Tabelle passt nicht in die Box", nodeId: n.id, pageId: dc.pageId });
    }
    const rowH = size * lh + 2 * pad;
    canvas.save();
    canvas.clipRect(ck.LTRBRect(0, 0, box.w, box.h), ck.ClipOp.Intersect, false);
    allRows.forEach((row, ri) => {
      let x = 0;
      row.forEach((cell, ci) => {
        if (ci >= colW.length) return;
        const col = n.columns[ci]!;
        const spec = specOf(cell, hasHeader && ri === 0, col.alignH ?? "left");
        const para = this.buildParagraph({ ...spec, wrap: "word" }, size, { maxLines: 1, ellipsis: true });
        para.layout(Math.max(1, (colW[ci]! - 2 * pad) * TU));
        canvas.save();
        canvas.scale(k / TU, k / TU);
        canvas.drawParagraph(para, (x + pad) * TU, (ri * rowH + pad) * TU);
        canvas.restore();
        para.delete();
        x += colW[ci]!;
      });
    });
    canvas.restore();
    const borders = n.borders ?? "outer";
    if (borders !== "none") {
      const t = Math.max(1, Math.round((n.borderWidthMm ?? 0.25) * k));
      const p = this.fillPaint(true, false);
      const tableH = Math.min(box.h, Math.round(rowH * allRows.length * k));
      if (borders === "outer" || borders === "all") {
        this.dashedRect(0, 0, box.w, t, undefined, k, false, p);
        this.dashedRect(0, tableH - t, box.w, tableH, undefined, k, false, p);
        this.dashedRect(0, 0, t, tableH, undefined, k, true, p);
        this.dashedRect(box.w - t, 0, box.w, tableH, undefined, k, true, p);
      }
      if (borders === "all" || borders === "horizontal") {
        for (let i = 1; i < allRows.length; i++) {
          const y = Math.round(i * rowH * k - t / 2);
          this.dashedRect(0, y, box.w, y + t, undefined, k, false, p);
        }
      }
      if (borders === "all") {
        let x = 0;
        for (let i = 0; i < colW.length - 1; i++) {
          x += colW[i]!;
          const xd = Math.round(x * k - t / 2);
          this.dashedRect(xd, 0, xd + t, tableH, undefined, k, true, p);
        }
      }
      p.delete();
    }
  }

  private scaleRgba(rgba: Uint8Array, width: number, height: number, factor: number, nearest: boolean) {
    const ck = this.ck;
    const tw = Math.max(1, Math.round(width * factor));
    const th = Math.max(1, Math.round(height * factor));
    const src = ck.MakeImage({ width, height, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Unpremul, colorSpace: ck.ColorSpace.SRGB }, rgba, width * 4)!;
    const surface = ck.MakeSurface(tw, th)!;
    const c = surface.getCanvas();
    c.clear(ck.WHITE);
    c.drawImageRectOptions(src, ck.XYWHRect(0, 0, width, height), ck.XYWHRect(0, 0, tw, th), nearest ? ck.FilterMode.Nearest : ck.FilterMode.Linear, ck.MipmapMode.None, null);
    const out = c.readPixels(0, 0, { width: tw, height: th, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Unpremul, colorSpace: ck.ColorSpace.SRGB }) as Uint8Array;
    surface.delete();
    src.delete();
    return { rgba: new Uint8Array(out), width: tw, height: th };
  }
}

interface DrawCtx {
  canvas: Canvas;
  /** dots per mm (incl. page scale) */
  k: number;
  diags: Diagnostic[];
  pageId: string;
  evalCtx: EvalContext;
  ctx: RenderContext;
}
interface LocalBox {
  w: number;
  h: number;
  wMm: number;
  hMm: number;
}

// ------------------------------------------------------------------------------------------------
// helpers

function spanFont(s: Span, styleFont: FontRef | undefined, doc: LabelDocument): FontRef | undefined {
  if (!s.font && !s.bold && !s.italic) return undefined;
  const base: FontRef = { ...DEFAULT_FONT, ...(doc.defaults?.font ?? {}), ...(styleFont ?? {}), ...(s.font ?? {}) };
  return { ...base, weight: s.bold ? Math.max(700, base.weight ?? 400) : base.weight, style: s.italic ? "italic" : base.style };
}

function normRot(r: number): number {
  const v = ((r % 360) + 360) % 360;
  return v;
}

export function sides(s: Sides | undefined): [number, number, number, number] {
  if (s === undefined) return [0, 0, 0, 0];
  if (typeof s === "number") return [s, s, s, s];
  if (s.length === 2) return [s[0], s[1], s[0], s[1]];
  return [s[0], s[1], s[2], s[3]];
}

function len(l: Length, ref: number): number {
  if (typeof l === "number") return l;
  return (parseFloat(l) / 100) * ref;
}

function setLen(yn: YNode, prop: "FlexBasis" | "MinWidth" | "MaxWidth" | "MinHeight" | "MaxHeight", l: Length | "auto") {
  const any = yn as unknown as Record<string, (v: number | string) => void>;
  if (l === "auto") {
    if (prop === "FlexBasis") (yn as unknown as { setFlexBasisAuto(): void }).setFlexBasisAuto();
    return;
  }
  if (typeof l === "number") any[`set${prop}`]!.call(yn, l);
  else any[`set${prop}Percent`]!.call(yn, parseFloat(l));
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function hiddenEntry(n: LabelNode, pageId: string, text?: string): LayoutEntry {
  return { nodeId: n.id, pageId, xMm: 0, yMm: 0, widthMm: 0, heightMm: 0, rotation: 0, visible: false, resolvedText: text };
}

const graphemeSeg = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;
function insertBreakOpportunities(s: string): string {
  const parts = graphemeSeg ? Array.from(graphemeSeg.segment(s), (x) => x.segment) : Array.from(s);
  return parts.join("​");
}

function decodeDataUrl(url: string): Uint8Array {
  const m = /^data:[^;,]+;base64,(.*)$/s.exec(url);
  if (!m) throw new Error("unsupported data url");
  const bin = atob(m[1]!);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function dedupe(d: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return d.filter((x) => {
    const key = `${x.severity}|${x.code}|${x.nodeId ?? ""}|${x.pageId ?? ""}|${x.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Printer-side transform of a finished label bitmap: calibration shift, output rotation, crop to the print head
 * according to `media.alignment` (spec 4.5, 8.2). Shared by documents and rastered foreign pages (4.8). */
export function outputTransform(
  bm: MonoBitmap,
  ctx: Pick<RenderContext, "dpi" | "calibration" | "outputRotation" | "media">,
  diags: Diagnostic[],
  pageId: string,
): MonoBitmap {
  if (ctx.calibration) {
    const dx = Math.round((ctx.calibration.offsetXMm * ctx.dpi) / 25.4);
    const dy = Math.round((ctx.calibration.offsetYMm * ctx.dpi) / 25.4);
    bm = shiftBitmap(bm, dx, dy);
  }
  bm = rotateBitmap(bm, ctx.outputRotation ?? 0);
  if (ctx.media?.printWidthDots && bm.widthDots > ctx.media.printWidthDots) {
    const max = ctx.media.printWidthDots;
    const c = cropWidth(bm, max, ctx.media.alignment === "center" ? Math.floor((bm.widthDots - max) / 2) : 0);
    if (c.cutBlack) diags.push({ severity: "error", code: "content_outside_printable_area", message: "Inhalt liegt außerhalb des druckbaren Bereichs", pageId });
    bm = c.bitmap;
  }
  return bm;
}
