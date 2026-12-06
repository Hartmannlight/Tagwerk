// Dispatcher (spec 5.4): event driven + 10 s safety tick; at most one dispatched|printing job per printer.
import type { NodeGateway } from "../nodes/gateway.ts";
import type { PrinterService } from "../printers/service.ts";
import type { JobService } from "./service.ts";

export class Dispatcher {
  private jobs: JobService;
  private printers: PrinterService;
  private gateway: NodeGateway;
  private scheduled = false;
  private tick?: NodeJS.Timeout;
  private stopped = false;

  constructor(deps: { jobs: JobService; printers: PrinterService; gateway: NodeGateway }) {
    this.jobs = deps.jobs;
    this.printers = deps.printers;
    this.gateway = deps.gateway;
    this.jobs.onReady = () => this.kick();
    this.gateway.onChange = () => this.kick();
  }

  start(intervalMs = 10_000) {
    this.tick = setInterval(() => this.kick(), intervalMs);
    this.tick.unref();
    this.kick();
  }

  stop() {
    this.stopped = true;
    if (this.tick) clearInterval(this.tick);
  }

  /** Coalesces bursts of events into one pass on the next macrotask. */
  kick() {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      try {
        this.pass();
      } catch (e) {
        console.error("dispatcher pass failed", e);
      }
    });
  }

  pass() {
    for (const printerId of this.jobs.printersWithReadyJobs()) {
      const printer = this.printers.get(printerId);
      if (!printer || printer.deleted || !printer.adopted || printer.paused) continue;
      if (!printer.nodeId || !this.gateway.isOnline(printer.nodeId) || !this.printers.online(printer))
        continue;
      if (this.jobs.printerBusy(printerId)) continue;
      const job = this.jobs.nextReady(printerId);
      if (!job) continue;
      if (!this.jobs.recheckBeforeDispatch(job, printer)) {
        this.kick();
        continue;
      }
      const offer = this.jobs.dispatch(job, printer);
      if (!offer) continue;
      if (!this.gateway.sendOffer(offer))
        this.jobs.backToReady(offer.attemptId, "node_offline", "Node nicht erreichbar");
    }
  }
}
