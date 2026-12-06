// Preview client: one worker per tab, latest-wins scheduling (a request in flight is never interrupted; only the newest waiting one is sent).
import type { FontRegistryEntry, RenderContext } from "@tagwerk/render";
import type { LabelDocument } from "@tagwerk/label-format";
import type { WorkerRequest, WorkerResponse } from "./worker.ts";

export type PreviewResult = Extract<WorkerResponse, { kind: "rendered" }>;
export interface PreviewJob {
  doc: LabelDocument;
  data: Record<string, unknown>;
  ctx: Omit<RenderContext, "components">;
  components?: Record<string, LabelDocument>;
  mode: "gray" | "mono";
  pxPerMm?: number;
}

class PreviewClient {
  private worker: Worker;
  private ready: Promise<void>;
  private seq = 0;
  private busy = false;
  private waiting: {
    job: PreviewJob;
    resolve: (r: PreviewResult | null) => void;
    reject: (e: Error) => void;
  } | null = null;
  private current: {
    id: number;
    resolve: (r: PreviewResult | null) => void;
    reject: (e: Error) => void;
  } | null = null;

  constructor(fonts: FontRegistryEntry[]) {
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "tagwerk-preview",
    });
    this.ready = new Promise((resolve, reject) => {
      const onMsg = (ev: MessageEvent<WorkerResponse>) => {
        if (ev.data.kind === "ready") resolve();
        else if (ev.data.kind === "error" && ev.data.id === undefined) reject(new Error(ev.data.message));
      };
      this.worker.addEventListener("message", onMsg);
    });
    this.worker.addEventListener("message", (ev: MessageEvent<WorkerResponse>) => this.onMessage(ev.data));
    this.worker.postMessage({ kind: "init", fonts } satisfies WorkerRequest);
  }

  setFonts(fonts: FontRegistryEntry[]) {
    this.worker.postMessage({ kind: "fonts", fonts } satisfies WorkerRequest);
  }

  addLocalFont(entry: FontRegistryEntry, bytes: Uint8Array) {
    this.worker.postMessage({ kind: "localFont", entry, bytes } satisfies WorkerRequest);
  }

  whenReady() {
    return this.ready;
  }

  /** Resolves with the result, or null when a newer request superseded this one before it was sent. */
  render(job: PreviewJob): Promise<PreviewResult | null> {
    return new Promise((resolve, reject) => {
      if (this.waiting) this.waiting.resolve(null);
      this.waiting = { job, resolve, reject };
      void this.pump();
    });
  }

  private async pump() {
    if (this.busy || !this.waiting) return;
    this.busy = true;
    await this.ready.catch(() => undefined);
    const w = this.waiting;
    this.waiting = null;
    if (!w) {
      this.busy = false;
      return;
    }
    const id = ++this.seq;
    this.current = { id, resolve: w.resolve, reject: w.reject };
    this.worker.postMessage({ kind: "render", id, ...w.job } satisfies WorkerRequest);
  }

  private onMessage(m: WorkerResponse) {
    if (m.kind === "ready") return;
    if (!this.current || m.id !== this.current.id) return;
    const c = this.current;
    this.current = null;
    this.busy = false;
    if (m.kind === "rendered") c.resolve(m);
    else c.reject(new Error(m.message));
    void this.pump();
  }
}

let client: PreviewClient | null = null;
export function previewClient(fonts: FontRegistryEntry[]): PreviewClient {
  if (!client) client = new PreviewClient(fonts);
  return client;
}
