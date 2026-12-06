/// <reference lib="webworker" />
// Live preview in a Web Worker (spec 10.2/13): the same @tagwerk/render engine as the hub, CanvasKit + Yoga as WASM.
import CanvasKitModule from "canvaskit-wasm";
import type { CanvasKit } from "canvaskit-wasm";
import ckWasmUrl from "canvaskit-wasm/bin/canvaskit.wasm?url";
// "yoga-layout/load" instead of "yoga-layout": the main entry uses top-level await, which delays the worker's
// message handler so the first message (init) is lost in module workers.
import * as yogaLoad from "yoga-layout/load";
import { RenderEngine, type FontRegistryEntry, type LayoutEntry, type RenderContext } from "@tagwerk/render";
import type { LabelDocument } from "@tagwerk/label-format";

export type WorkerRequest =
  | { kind: "init"; fonts: FontRegistryEntry[] }
  /** replaces the font registry (after uploads) */
  | { kind: "fonts"; fonts: FontRegistryEntry[] }
  /** a local system font not (yet) on the hub: bytes are used directly (spec 4.7) */
  | { kind: "localFont"; entry: FontRegistryEntry; bytes: Uint8Array }
  | {
      kind: "render";
      id: number;
      doc: LabelDocument;
      data: Record<string, unknown>;
      ctx: Omit<RenderContext, "components">;
      components?: Record<string, LabelDocument>;
      mode: "gray" | "mono";
      pxPerMm?: number;
    };

export type WorkerResponse =
  | { kind: "ready"; ms: number }
  | { kind: "error"; id?: number; message: string }
  | {
      kind: "rendered";
      id: number;
      ms: number;
      pages: { pageId: string; width: number; height: number; rgba: Uint8Array }[];
      /** page sizes in mm and node geometry (selection, hit testing; spec 4.2 LayoutResult) */
      pagesMm: { pageId: string; widthMm: number; heightMm: number }[];
      layout: LayoutEntry[];
      diagnostics: { severity: string; code: string; message: string; nodeId?: string }[];
    };

// canvaskit.js is CommonJS; its default export is the init function
const CanvasKitInit = CanvasKitModule as unknown as (opts: {
  locateFile(f: string): string;
}) => Promise<CanvasKit>;

declare const self: DedicatedWorkerGlobalScope;

const cache = new Map<string, Promise<Uint8Array>>();
async function fetchBytes(assetId: string): Promise<Uint8Array> {
  let p = cache.get(assetId);
  if (!p) {
    p = fetch(`/api/v1/assets/${encodeURIComponent(assetId)}`, { credentials: "same-origin" }).then(
      async (r) => {
        if (!r.ok) throw new Error(`asset ${assetId}: HTTP ${r.status}`);
        return new Uint8Array(await r.arrayBuffer());
      },
    );
    cache.set(assetId, p);
    p.catch(() => cache.delete(assetId));
  }
  return p;
}

let engine: Promise<RenderEngine> | null = null;
let registry: FontRegistryEntry[] = [];

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (msg.kind === "fonts") {
    const local = registry.filter((f) => !msg.fonts.some((x) => x.assetId === f.assetId) && cache.has(f.assetId));
    registry = [...msg.fonts, ...local];
    return;
  }
  if (msg.kind === "localFont") {
    cache.set(msg.entry.assetId, Promise.resolve(msg.bytes));
    if (!registry.some((f) => f.assetId === msg.entry.assetId)) registry = [...registry, msg.entry];
    return;
  }
  if (msg.kind === "init") {
    registry = msg.fonts;
    const t0 = performance.now();
    engine = (async () => {
      const [canvasKit, Yoga] = await Promise.all([
        CanvasKitInit({ locateFile: () => ckWasmUrl }),
        yogaLoad.loadYoga(),
      ]);
      const yoga = { ...yogaLoad, default: Yoga } as unknown as Parameters<
        typeof RenderEngine.create
      >[0]["yoga"];
      return RenderEngine.create({
        canvasKit,
        yoga,
        fonts: { list: () => registry, load: fetchBytes },
        assets: { load: fetchBytes },
      });
    })();
    try {
      const e = await engine;
      // warm up: default fonts + first layout
      const req = {
        fonts: msg.fonts
          .filter(
            (f) => f.family === "Inter" && f.style === "normal" && (f.weight === 400 || f.weight === 700),
          )
          .map((f) => f.assetId),
        images: [],
      };
      await e.preload(req);
      const ms = Math.round(performance.now() - t0);
      console.debug(`[tagwerk] preview engine ready in ${ms} ms`);
      self.postMessage({ kind: "ready", ms } satisfies WorkerResponse);
    } catch (err) {
      self.postMessage({ kind: "error", message: String(err) } satisfies WorkerResponse);
    }
    return;
  }
  if (msg.kind === "render") {
    try {
      if (!engine) throw new Error("not initialised");
      const e = await engine;
      const t0 = performance.now();
      const comps = msg.components ?? {};
      const ctx: RenderContext = { ...msg.ctx, components: (id, v) => comps[`${id}@${v}`] };
      const req = e.requirements(msg.doc, msg.data, ctx);
      await e.preload(req);
      const res = e.renderPreview(msg.doc, msg.data, ctx, { mode: msg.mode, pxPerMm: msg.pxPerMm });
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      const out: WorkerResponse = {
        kind: "rendered",
        id: msg.id,
        ms,
        pages: res.pages,
        pagesMm: res.layout.pages,
        layout: res.layout.nodes,
        diagnostics: res.diagnostics.map((d) => ({ severity: d.severity, code: d.code, message: d.message, nodeId: d.nodeId })),
      };
      self.postMessage(
        out,
        res.pages.map((p) => p.rgba.buffer as ArrayBuffer),
      );
    } catch (err) {
      self.postMessage({
        kind: "error",
        id: msg.id,
        message: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponse);
    }
  }
};
