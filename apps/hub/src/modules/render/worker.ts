// Render worker (worker_threads): CanvasKit + Yoga + fonts loaded once, warm (spec 2.4).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { Diagnostic, LabelDocument } from "@tagwerk/label-format";
import { ENGINE_VERSION, type FontRegistryEntry, type RenderContext } from "@tagwerk/render";
import { createEngine, encodeMonoPng } from "@tagwerk/render/node";
import { rasterize } from "./rasterize.ts";
import type { PreviewTask, PreviewTaskResult, RasterizeTask, RenderTask, RenderTaskResult } from "./types.ts";

const blobDir: string = (workerData as { blobDir: string }).blobDir;

function blobPath(id: string) {
  const hex = id.startsWith("sha256:") ? id.slice(7) : id;
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`invalid asset id ${id}`);
  return join(blobDir, hex.slice(0, 2), hex);
}

let fontList: FontRegistryEntry[] = [];
const enginePromise = createEngine(
  { list: () => fontList, load: async (id) => new Uint8Array(await readFile(blobPath(id))) },
  { load: async (id) => new Uint8Array(await readFile(blobPath(id))) },
);

function withComponents(ctx: RenderContext, comps?: Record<string, LabelDocument>): RenderContext {
  if (!comps) return ctx;
  return { ...ctx, components: (id, v) => comps[`${id}@${v}`] };
}

function dedupe(diags: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return diags.filter((d) => {
    const k = `${d.severity}|${d.code}|${d.nodeId ?? ""}|${d.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function runMono(task: RenderTask): Promise<RenderTaskResult> {
  const t0 = performance.now();
  const engine = await enginePromise;
  fontList = task.fonts;
  const labels: RenderTaskResult["labels"] = [];
  const diagnostics: Diagnostic[] = [];
  // one render per (record, copy); every page becomes a label
  const groups = new Map<string, typeof task.labels>();
  for (const l of task.labels) {
    const k = `${l.recordIndex}:${l.copyIndex}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(l);
  }
  for (const group of groups.values()) {
    const first = group[0]!;
    const ctx = withComponents(first.ctx, task.components);
    await engine.preload(engine.requirements(task.doc, first.data, ctx));
    const res = engine.renderMono(task.doc, first.data, ctx);
    diagnostics.push(
      ...res.diagnostics.map((d) => ({ ...d, details: { ...(d.details ?? {}), record: first.recordIndex } })),
    );
    group.forEach((l, i) => {
      const page = res.pages[i];
      if (!page) return;
      labels.push({
        index: l.index,
        recordIndex: l.recordIndex,
        copyIndex: l.copyIndex,
        pageId: page.pageId,
        png: encodeMonoPng(page.bitmap),
        widthDots: page.bitmap.widthDots,
        heightDots: page.bitmap.heightDots,
      });
    });
  }
  return {
    engineVersion: ENGINE_VERSION,
    labels,
    diagnostics: dedupe(diagnostics),
    ms: performance.now() - t0,
  };
}

async function runPreview(task: PreviewTask): Promise<PreviewTaskResult> {
  const engine = await enginePromise;
  fontList = task.fonts;
  const ctx = withComponents(task.ctx, task.components);
  await engine.preload(engine.requirements(task.doc, task.data, ctx));
  const res = engine.renderMono(task.doc, task.data, ctx);
  return {
    engineVersion: ENGINE_VERSION,
    pages: res.pages.map((p) => ({
      pageId: p.pageId,
      width: p.bitmap.widthDots,
      height: p.bitmap.heightDots,
      png: encodeMonoPng(p.bitmap),
    })),
    diagnostics: res.diagnostics,
  };
}

type Msg = { id: number; task: RenderTask | PreviewTask | RasterizeTask | { kind: "ping" } } | { exit: true };

parentPort!.on("message", async (msg: Msg) => {
  if ("exit" in msg) {
    // graceful shutdown: terminate() while CanvasKit's WASM is still compiling or running aborts the whole process
    // (V8 "Check failed: (location_) != nullptr"), so the worker leaves on its own once the engine has settled
    await enginePromise.catch(() => undefined);
    parentPort!.close();
    return;
  }
  try {
    let result: unknown;
    if (msg.task.kind === "ping") {
      await enginePromise;
      result = "pong";
    } else if (msg.task.kind === "mono") result = await runMono(msg.task);
    else if (msg.task.kind === "rasterize") result = await rasterize(msg.task);
    else result = await runPreview(msg.task);
    parentPort!.postMessage({ id: msg.id, ok: true, result });
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: String((e as Error)?.stack ?? e) });
  }
});
