// Test double for a node with a `virtual` printer (mirrors crates/drivers virtual behaviours, spec 8.7).
import { inflateRawSync } from "node:zlib";
import WebSocket from "ws";
import {
  SUBPROTOCOL,
  decodeBinaryFrame,
  encodeMessage,
  parseMessage,
  type Envelope,
  type InflightReport,
  type Payload,
} from "@tagwerk/protocol";

export type Behavior =
  | "ok"
  | "reject_offline"
  | "fail_before_start"
  | "fail_midway_unknown"
  | "fail_midway_safe"
  | "slow"
  | "disconnect_midway"
  | "hang";

export const VIRTUAL_CAPS: Payload<"printer.discovered">["capabilities"] = {
  dpi: 203,
  printWidthDots: 832,
  accepts: ["raster"],
  mediaAlignment: "left",
  thermalTransfer: false,
  cutter: false,
  peeler: false,
  deviceConfirmation: true,
  statusQuery: true,
  odometer: false,
  battery: false,
};

interface RunningJob {
  offer: Payload<"job.offer">;
  pages: Map<string, Uint8Array>;
  labelsDone: number;
}

export class FakeNode {
  ws!: WebSocket;
  url: string;
  token: string;
  behavior: Behavior = "ok";
  latencyMs = 5;
  confirmation: "transport" | "device" = "device";
  printerId: string | null = null;
  received: Envelope[] = [];
  printed: { jobId: string; labels: number; pageBytes: number[] }[] = [];
  /** raw job payloads (identity encoding, spec 7.3 `job.raw`) */
  raw: { jobId: string; t: string; text: string }[] = [];
  /** reports to send in the next hello */
  inflight: InflightReport[] = [];
  running: RunningJob | null = null;
  private seq = 0;
  private waiters: { pred: (m: Envelope) => boolean; resolve: (m: Envelope) => void }[] = [];

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  private id() {
    return `n${++this.seq}`;
  }

  send<T extends Parameters<typeof encodeMessage>[0]>(t: T, p: Payload<T>, re?: string) {
    this.ws.send(encodeMessage(t, this.id(), p, re));
  }

  waitFor(pred: (m: Envelope) => boolean, timeoutMs = 5000): Promise<Envelope> {
    const hit = this.received.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) {
          this.waiters.splice(i, 1);
          reject(new Error("fake node: timeout waiting for message"));
        }
      }, timeoutMs).unref();
    });
  }

  async connect(opts: { discover?: boolean } = {}): Promise<Payload<"welcome">> {
    this.received = [];
    this.ws = new WebSocket(this.url, SUBPROTOCOL, { headers: { Authorization: `Bearer ${this.token}` } });
    let pendingOffer: RunningJob | null = null;
    this.ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const { header, payload } = decodeBinaryFrame(new Uint8Array(data as Buffer));
        if (pendingOffer && header.jobId === pendingOffer.offer.jobId) {
          if (header.encoding === "identity") this.raw.push({ jobId: header.jobId, t: header.t, text: Buffer.from(payload).toString("utf8") });
          pendingOffer.pages.set(header.hash!, header.encoding === "identity" ? payload : inflateRawSync(payload));
          if (pendingOffer.pages.size === pendingOffer.offer.pages.length) {
            const job = pendingOffer;
            pendingOffer = null;
            void this.execute(job);
          }
        }
        return;
      }
      const parsed = parseMessage(data.toString());
      if (!parsed.ok) return;
      const m = parsed.msg;
      this.received.push(m);
      for (const w of [...this.waiters]) {
        if (w.pred(m)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
      if (m.t === "job.offer") {
        const offer = m.p as Payload<"job.offer">;
        if (this.running)
          return this.send("job.rejected", {
            jobId: offer.jobId,
            attemptId: offer.attemptId,
            code: "busy",
            message: "busy",
          });
        if (this.behavior === "reject_offline")
          return this.send("job.rejected", {
            jobId: offer.jobId,
            attemptId: offer.attemptId,
            code: "printer_offline",
            message: "virtuell offline",
          });
        pendingOffer = { offer, pages: new Map(), labelsDone: 0 };
      } else if (m.t === "job.cancel") {
        const p = m.p as Payload<"job.cancel">;
        if (pendingOffer?.offer.attemptId === p.attemptId) {
          pendingOffer = null;
          this.send("job.canceled", p);
        } else this.send("job.cancel_rejected", p);
      } else if (m.t === "printer.attach") {
        this.printerId = (m.p as Payload<"printer.attach">).printerId;
        this.sendStatus("ready");
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
      this.ws.once("unexpected-response", (_req, res) => reject(new Error(`ws ${res.statusCode}`)));
    });
    this.send("hello", {
      protocol: 1,
      nodeVersion: "0.0.0-test",
      platform: { os: "linux", arch: "x86_64", hostname: "fake" },
      drivers: [{ name: "virtual", version: "0" }],
      inflight: this.inflight,
    });
    const welcome = (await this.waitFor((m) => m.t === "welcome")).p as Payload<"welcome">;
    this.inflight = [];
    const attached = welcome.printers.find((p) => p.driver === "virtual");
    if (attached) {
      this.printerId = attached.printerId;
    }
    if (opts.discover !== false) {
      this.send("printer.discovered", {
        localId: "virtual:test",
        driver: "virtual",
        model: "Virtual 203dpi",
        connection: { kind: "virtual", name: "test" },
        capabilities: VIRTUAL_CAPS,
        settingsSchema: { type: "object", properties: {} },
        actions: [],
      });
    }
    if (this.printerId) this.sendStatus("ready");
    return welcome;
  }

  sendStatus(state: "ready" | "offline" | "printing") {
    if (!this.printerId) return;
    this.send("printer.status", {
      printerId: this.printerId,
      status: { state, conditions: [] },
      at: new Date().toISOString(),
    });
  }

  /** wait until the hub attached the virtual printer */
  async attachedPrinter(): Promise<string> {
    if (this.printerId) return this.printerId;
    const m = await this.waitFor((x) => x.t === "printer.attach");
    return (m.p as Payload<"printer.attach">).printerId;
  }

  private sleep(ms: number) {
    return new Promise((r) => setTimeout(r, ms));
  }

  private async execute(job: RunningJob) {
    const { jobId, attemptId } = job.offer;
    const total = job.offer.sequence.length;
    this.running = job;
    this.send("job.accepted", { jobId, attemptId });
    if (this.behavior === "fail_before_start") {
      this.running = null;
      this.send("job.failed", {
        jobId,
        attemptId,
        labelsDone: 0,
        bytesSent: 0,
        safe: true,
        code: "device_error",
        message: "virtuell: Fehler vor Start",
      });
      return;
    }
    this.send("job.started", { jobId, attemptId });
    const latency = this.behavior === "slow" ? this.latencyMs * 10 : this.latencyMs;
    const pageBytes: number[] = [];
    for (let i = 0; i < total; i++) {
      if (this.behavior === "hang") return; // simulates a node that stops talking mid-print
      await this.sleep(latency);
      const midway = i === Math.floor(total / 2) && i > 0;
      if (midway && this.behavior === "fail_midway_unknown") {
        this.running = null;
        this.send("job.failed", {
          jobId,
          attemptId,
          labelsDone: job.labelsDone,
          bytesSent: 100,
          safe: false,
          code: "communication_error",
          message: "virtuell: Abbruch mitten im Druck",
        });
        return;
      }
      if (midway && this.behavior === "fail_midway_safe") {
        this.running = null;
        this.send("job.failed", {
          jobId,
          attemptId,
          labelsDone: job.labelsDone,
          bytesSent: 100,
          safe: true,
          code: "paper_out",
          message: "virtuell: Papier leer",
        });
        return;
      }
      if (midway && this.behavior === "disconnect_midway") {
        // keeps printing offline, reports the result in the next hello (spec 7.5)
        this.ws.close();
        job.labelsDone = total;
        this.running = null;
        this.inflight.push({
          jobId,
          attemptId,
          printerId: job.offer.printerId,
          state: "completed",
          labelsDone: total,
          bytesSent: 1000,
          confirmation: this.confirmation,
        });
        this.printed.push({ jobId, labels: total, pageBytes });
        return;
      }
      pageBytes.push(job.pages.get(job.offer.pages[job.offer.sequence[i]!]!.hash)!.length);
      job.labelsDone = i + 1;
      this.send("job.progress", {
        jobId,
        attemptId,
        labelsDone: job.labelsDone,
        confirmation: this.confirmation,
      });
    }
    this.running = null;
    this.printed.push({ jobId, labels: total, pageBytes });
    this.send("job.completed", {
      jobId,
      attemptId,
      labelsDone: total,
      bytesSent: 1000,
      confirmation: this.confirmation,
    });
  }

  close() {
    this.ws?.close();
  }

  /** simulated crash: socket dropped without close handshake */
  crash() {
    this.ws?.terminate();
  }
}
