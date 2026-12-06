// Render worker pool (spec 2.4): size = min(4, cores); rendering never blocks the event loop.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type {
  PreviewTask,
  PreviewTaskResult,
  RasterizeTask,
  RasterizeTaskResult,
  RenderTask,
  RenderTaskResult,
} from "./types.ts";

type Task = RenderTask | PreviewTask | RasterizeTask | { kind: "ping" };
interface Pending {
  id: number;
  task: Task;
  resolve(v: unknown): void;
  reject(e: Error): void;
}

interface Slot {
  worker: Worker;
  busy: Pending | null;
}

export class RenderPool {
  private slots: Slot[] = [];
  private queue: Pending[] = [];
  private nextId = 1;
  private closed = false;
  private blobDir: string;
  readonly size: number;

  constructor(opts: { blobDir: string; size?: number }) {
    this.blobDir = opts.blobDir;
    this.size = opts.size ?? Math.max(1, Math.min(4, availableParallelism()));
    for (let i = 0; i < this.size; i++) this.slots.push(this.spawn());
  }

  private spawn(): Slot {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), {
      workerData: { blobDir: this.blobDir },
    });
    const slot: Slot = { worker, busy: null };
    worker.on("message", (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const p = slot.busy;
      slot.busy = null;
      worker.unref();
      if (p && p.id === msg.id) {
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error));
      }
      this.pump();
    });
    worker.on("error", (err) => {
      const p = slot.busy;
      slot.busy = null;
      p?.reject(err);
    });
    worker.on("exit", () => {
      if (this.closed) return;
      const p = slot.busy;
      slot.busy = null;
      p?.reject(new Error("render worker exited"));
      const i = this.slots.indexOf(slot);
      if (i >= 0) this.slots[i] = this.spawn();
      this.pump();
    });
    worker.unref();
    return slot;
  }

  private pump() {
    for (const slot of this.slots) {
      if (slot.busy) continue;
      const next = this.queue.shift();
      if (!next) return;
      slot.busy = next;
      slot.worker.ref();
      slot.worker.postMessage({ id: next.id, task: next.task });
    }
  }

  private run<T>(task: Task): Promise<T> {
    if (this.closed) return Promise.reject(new Error("render pool closed"));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, task, resolve: resolve as (v: unknown) => void, reject });
      this.pump();
    });
  }

  render(task: RenderTask): Promise<RenderTaskResult> {
    return this.run(task);
  }
  preview(task: PreviewTask): Promise<PreviewTaskResult> {
    return this.run(task);
  }
  rasterize(task: RasterizeTask): Promise<RasterizeTaskResult> {
    return this.run(task);
  }
  /** Resolves when every worker has loaded CanvasKit (readyz). */
  async warm(): Promise<void> {
    await Promise.all(this.slots.map(() => this.run<string>({ kind: "ping" })));
  }
  get queued() {
    return this.queue.length;
  }
  async close() {
    this.closed = true;
    for (const p of this.queue) p.reject(new Error("render pool closed"));
    this.queue = [];
    await Promise.all(
      this.slots.map(
        (s) =>
          new Promise<void>((done) => {
            // ask the worker to leave (see worker.ts); terminate only as a fallback
            const timer = setTimeout(() => void s.worker.terminate().then(() => done()), 10_000);
            s.worker.once("exit", () => {
              clearTimeout(timer);
              done();
            });
            s.worker.ref();
            s.worker.postMessage({ exit: true });
          }),
      ),
    );
  }
}
