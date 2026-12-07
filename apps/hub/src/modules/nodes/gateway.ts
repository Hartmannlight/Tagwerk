// Node WebSocket gateway (spec 7.3–7.5): session, discovery, status, job messages, settings/actions.
import { readFileSync } from "node:fs";
import type { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  encodeBinaryFrame,
  encodeMessage,
  parseMessage,
  type Envelope,
  type MessageType,
  type Payload,
} from "@tagwerk/protocol";
import type { EventBus } from "../events/bus.ts";
import type { JobService, Offer } from "../jobs/service.ts";
import { identityKeyOf, type PrinterRow, type PrinterService } from "../printers/service.ts";
import type { NodeRow, NodeService } from "./service.ts";

/** one version for hub, node, protocol and API client (spec 13.6); set by deploy/release/set-version.sh */
export const HUB_VERSION: string = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;
const PING_MS = 15_000;
const DEAD_MS = 45_000;
const HELLO_TIMEOUT_MS = 10_000;

interface Log {
  info(o: object, m?: string): void;
  warn(o: object, m?: string): void;
  debug(o: object, m?: string): void;
}

interface Conn {
  node: NodeRow;
  ws: WebSocket;
  ready: boolean;
  lastPong: number;
  attached: Set<string>;
  /** identity keys of the devices this node currently reports (printer.discovered minus printer.gone) */
  present: Map<string, Payload<"printer.discovered">>;
  pending: Map<string, { resolve(v: Envelope): void; reject(e: Error): void; timer: NodeJS.Timeout }>;
  timer?: NodeJS.Timeout;
}

export class NodeGateway {
  private conns = new Map<string, Conn>();
  private nodes: NodeService;
  private printers: PrinterService;
  private jobs: JobService;
  private bus: EventBus;
  private log: Log;
  private seq = 0;
  /** dispatcher kick */
  onChange: () => void = () => {};
  /** settings results by changeId */
  onSettingsApplied: (p: Payload<"settings.applied">) => void = () => {};

  constructor(deps: {
    nodes: NodeService;
    printers: PrinterService;
    jobs: JobService;
    bus: EventBus;
    log: Log;
  }) {
    this.nodes = deps.nodes;
    this.printers = deps.printers;
    this.jobs = deps.jobs;
    this.bus = deps.bus;
    this.log = deps.log;
    this.printers.isNodeOnline = (id) => !!this.conns.get(id)?.ready;
    this.printers.onAttachChanged = (p) => this.syncAttach(p);
    this.printers.nodeConflict = (id) => this.conflicts.get(id);
    this.jobs.sendCancel = (nodeId, jobId, attemptId) =>
      this.send(nodeId, "job.cancel", { jobId, attemptId });
  }

  isOnline(nodeId: string) {
    return !!this.conns.get(nodeId)?.ready;
  }
  connectedNodeIds() {
    return [...this.conns.values()].filter((c) => c.ready).map((c) => c.node.id);
  }

  private nextId() {
    return `h${(++this.seq).toString(36)}`;
  }

  send<T extends MessageType>(nodeId: string, t: T, p: Payload<T>, re?: string): boolean {
    const c = this.conns.get(nodeId);
    if (!c || c.ws.readyState !== c.ws.OPEN) return false;
    c.ws.send(encodeMessage(t, this.nextId(), p, re));
    return true;
  }

  /** Request/response over the node connection (settings.read, action.run). */
  request<T extends MessageType>(nodeId: string, t: T, p: Payload<T>, timeoutMs = 15_000): Promise<Envelope> {
    const c = this.conns.get(nodeId);
    if (!c?.ready) return Promise.reject(Object.assign(new Error("Node offline"), { code: "node_offline" }));
    const id = this.nextId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pending.delete(id);
        reject(Object.assign(new Error("Zeitüberschreitung bei der Node-Antwort"), { code: "node_timeout" }));
      }, timeoutMs);
      c.pending.set(id, { resolve, reject, timer });
      c.ws.send(encodeMessage(t, id, p));
    });
  }

  sendOffer(o: Offer): boolean {
    const c = this.conns.get(o.nodeId);
    if (!c?.ready || c.ws.readyState !== c.ws.OPEN) return false;
    c.ws.send(encodeMessage("job.offer", this.nextId(), o.offer));
    for (const pg of o.pages) {
      c.ws.send(
        encodeBinaryFrame(
          {
            t: o.offer.kind === "raw" ? "job.raw" : "job.page",
            jobId: o.offer.jobId,
            attemptId: o.attemptId,
            hash: pg.hash,
            encoding: pg.encoding ?? "deflate-raw",
          },
          pg.data,
        ),
      );
    }
    return true;
  }

  /** Attaches/detaches a printer at its node after adoption, deletion or capability override changes. */
  syncAttach(p: PrinterRow) {
    if (!p.nodeId) return;
    const c = this.conns.get(p.nodeId);
    if (!c?.ready) return;
    if (p.adopted && !p.deleted) {
      this.send(p.nodeId, "printer.attach", this.printers.attached(p));
      c.attached.add(p.id);
    } else if (c.attached.has(p.id)) {
      this.send(p.nodeId, "printer.detach", { printerId: p.id });
      c.attached.delete(p.id);
    }
  }

  /**
   * printer.discovered: assign to the existing printer by identity key, or create an unadopted one. A printer that shows
   * up at another node moves there (PRN-05: history, counters, settings stay with the printer row) and is detached from
   * the old node – unless the old node is online and still reports it, or it is busy: then it stays and is marked as
   * conflict until one side lets go (D-137).
   */
  private discovered(conn: Conn, p: Payload<"printer.discovered">) {
    const nodeId = conn.node.id;
    const existing = this.printers.findByIdentity(identityKeyOf(p));
    if (existing?.nodeId && existing.nodeId !== nodeId) {
      const old = this.conns.get(existing.nodeId);
      const oldStillHasIt = !!old?.ready && old.present.has(identityKeyOf(p));
      if (oldStillHasIt || this.jobs.printerBusy(existing.id)) {
        if (this.conflicts.get(existing.id) !== nodeId) {
          this.conflicts.set(existing.id, nodeId);
          this.log.warn(
            { printerId: existing.id, node: existing.nodeId, other: nodeId },
            "printer reported by two nodes",
          );
          this.printers.emitUpdated(existing.id);
        }
        return;
      }
      if (old?.attached.has(existing.id)) {
        this.send(existing.nodeId, "printer.detach", { printerId: existing.id });
        old.attached.delete(existing.id);
      }
      this.conflicts.delete(existing.id);
      this.log.info(
        { printerId: existing.id, from: existing.nodeId, to: nodeId },
        "printer moved to another node",
      );
      this.bus.emit("printer.moved", {
        printerId: existing.id,
        fromNodeId: existing.nodeId,
        toNodeId: nodeId,
      });
    }
    const row = this.printers.upsertDiscovered(nodeId, conn.node.kind, p);
    if (row.adopted && !row.deleted && !conn.attached.has(row.id)) this.syncAttach(row);
    this.printers.emitUpdated(row.id);
    this.onChange();
  }

  /** Re-evaluates pending conflicts after a node lost a device or disconnected. */
  private resolveConflicts() {
    for (const [printerId, otherNodeId] of [...this.conflicts]) {
      const other = this.conns.get(otherNodeId);
      const row = this.printers.get(printerId);
      const d = other?.ready && row ? other.present.get(row.identityKey) : undefined;
      if (!d) {
        this.conflicts.delete(printerId);
        if (row) this.printers.emitUpdated(printerId);
        continue;
      }
      this.discovered(other!, d);
    }
  }

  /** printerId → id of the second node that also reports it (shown in the Studio). */
  readonly conflicts = new Map<string, string>();

  disconnect(nodeId: string, code = 4003, reason = "revoked") {
    this.conns.get(nodeId)?.ws.close(code, reason);
  }

  /** Called after HTTP-level authentication of the upgrade request. */
  accept(ws: WebSocket, node: NodeRow, ip?: string) {
    const old = this.conns.get(node.id);
    if (old) {
      // only one active connection per node; the new one replaces the old one (close 4001)
      this.conns.delete(node.id);
      this.teardown(old, false);
      old.ws.close(4001, "replaced");
    }
    const conn: Conn = {
      node,
      ws,
      ready: false,
      lastPong: Date.now(),
      attached: new Set(),
      present: new Map(),
      pending: new Map(),
    };
    this.conns.set(node.id, conn);
    const helloTimer = setTimeout(() => {
      if (!conn.ready) ws.close(4002, "hello timeout");
    }, HELLO_TIMEOUT_MS);
    ws.on("pong", () => (conn.lastPong = Date.now()));
    conn.timer = setInterval(() => {
      if (Date.now() - conn.lastPong > DEAD_MS) {
        this.log.warn({ nodeId: node.id }, "node connection dead (no pong)");
        ws.terminate();
        return;
      }
      try {
        ws.ping();
      } catch {
        /* closed */
      }
    }, PING_MS);
    conn.timer.unref();
    ws.on("message", (data, isBinary) => {
      conn.lastPong = Date.now();
      if (isBinary) return; // nodes do not send binary frames in protocol v1
      const text = data.toString();
      const parsed = parseMessage(text);
      if (!parsed.ok) {
        this.log.warn(
          { nodeId: node.id, code: parsed.code, message: parsed.message },
          "invalid node message",
        );
        if (parsed.code === "unknown_type" || parsed.code === "invalid_payload") {
          ws.send(
            encodeMessage("error", this.nextId(), { code: parsed.code, message: parsed.message }, parsed.id),
          );
        }
        return;
      }
      clearTimeout(helloTimer);
      try {
        this.handle(conn, parsed.msg, ip);
      } catch (e) {
        this.log.warn({ nodeId: node.id, err: String(e), t: parsed.msg.t }, "node message handling failed");
      }
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (this.conns.get(node.id) === conn) {
        this.conns.delete(node.id);
        this.teardown(conn, true);
        this.resolveConflicts();
      }
    });
    ws.on("error", (e) => this.log.warn({ nodeId: node.id, err: String(e) }, "node socket error"));
  }

  private teardown(conn: Conn, lost: boolean) {
    if (conn.timer) clearInterval(conn.timer);
    for (const p of conn.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error("Node-Verbindung getrennt"), { code: "node_offline" }));
    }
    conn.pending.clear();
    if (!conn.ready) return;
    conn.ready = false;
    if (lost) {
      this.jobs.nodeLost(conn.node.id);
      this.bus.emit("node.disconnected", { nodeId: conn.node.id });
      for (const p of this.printers.list({ includeUnadopted: true }).filter((x) => x.nodeId === conn.node.id))
        this.printers.emitUpdated(p.id);
      this.log.info({ nodeId: conn.node.id }, "node disconnected");
    }
  }

  private handle(conn: Conn, msg: Envelope, ip?: string) {
    const nodeId = conn.node.id;
    if (msg.re && conn.pending.has(msg.re)) {
      const p = conn.pending.get(msg.re)!;
      conn.pending.delete(msg.re);
      clearTimeout(p.timer);
      p.resolve(msg);
      return;
    }
    if (!conn.ready && msg.t !== "hello") {
      conn.ws.send(
        encodeMessage("error", this.nextId(), { code: "hello_required", message: "hello erwartet" }, msg.id),
      );
      return;
    }
    switch (msg.t) {
      case "hello": {
        const p = msg.p as Payload<"hello">;
        if (p.protocol < PROTOCOL_VERSION - 1 || p.protocol > PROTOCOL_VERSION) {
          conn.ws.send(
            encodeMessage(
              "error",
              this.nextId(),
              { code: "protocol_unsupported", message: `Protokoll ${p.protocol} nicht unterstützt` },
              msg.id,
            ),
          );
          conn.ws.close(4004, "protocol_unsupported");
          return;
        }
        this.nodes.seen(nodeId, {
          platform: `${p.platform.os}/${p.platform.arch}`,
          version: p.nodeVersion,
          protocol: p.protocol,
          ip,
        });
        // inflight reports first: terminal results are acknowledged implicitly by `welcome` (D-104)
        const reported = new Set<string>();
        for (const r of p.inflight) {
          reported.add(r.attemptId);
          switch (r.state) {
            case "completed":
              this.jobs.completed(r.attemptId, {
                labelsDone: r.labelsDone,
                bytesSent: r.bytesSent,
                confirmation: r.confirmation ?? "transport",
              });
              break;
            case "failed":
              this.jobs.failed(r.attemptId, {
                labelsDone: r.labelsDone,
                bytesSent: r.bytesSent,
                safe: r.safe ?? false,
                code: r.code ?? "failed",
                message: r.message ?? "Fehler",
              });
              break;
            case "unknown":
              this.jobs.unknown(r.attemptId, {
                labelsDone: r.labelsDone,
                code: r.code ?? "node_restart",
                message: r.message ?? "Node wurde während des Drucks neu gestartet",
              });
              break;
            case "started":
              this.jobs.started(r.attemptId);
              if (r.labelsDone > 0)
                this.jobs.progress(r.attemptId, r.labelsDone, r.confirmation ?? "transport");
              break;
          }
        }
        // attempts the node does not know about: offered → ready; started → unknown (the node lost its marker)
        for (const a of this.jobs.activeAttempts(nodeId)) {
          if (reported.has(a.id)) continue;
          if (a.state === "offered")
            this.jobs.backToReady(a.id, "node_reconnected", "Angebot ging bei Verbindungsabbruch verloren");
          else
            this.jobs.unknown(a.id, {
              labelsDone: a.labelsDone,
              code: "node_lost_job",
              message: "Node kennt den laufenden Job nicht mehr",
            });
        }
        conn.ready = true;
        const printers = this.printers.attachedFor(nodeId);
        printers.forEach((pr) => conn.attached.add(pr.printerId));
        conn.ws.send(
          encodeMessage(
            "welcome",
            this.nextId(),
            {
              nodeId,
              hubVersion: HUB_VERSION,
              serverTime: new Date().toISOString(),
              statusIntervalSec: 30,
              printers,
            },
            msg.id,
          ),
        );
        this.bus.emit("node.connected", { nodeId });
        this.log.info({ nodeId, version: p.nodeVersion }, "node connected");
        for (const pr of this.printers.list().filter((x) => x.nodeId === nodeId))
          this.printers.emitUpdated(pr.id);
        this.onChange();
        return;
      }
      case "printer.discovered": {
        const p = msg.p as Payload<"printer.discovered">;
        conn.present.set(identityKeyOf(p), p);
        this.discovered(conn, p);
        return;
      }
      case "printer.gone": {
        const p = msg.p as Payload<"printer.gone">;
        for (const [k, d] of conn.present) if (d.localId === p.localId) conn.present.delete(k);
        const row = this.printers
          .list({ includeUnadopted: true })
          .find((x) => x.nodeId === nodeId && x.nodeLocalId === p.localId);
        if (row)
          this.printers.updateStatus(row.id, { state: "offline", conditions: [] }, new Date().toISOString());
        this.resolveConflicts();
        return;
      }
      case "printer.status": {
        const p = msg.p as Payload<"printer.status">;
        const row = this.printers.get(p.printerId);
        if (!row || row.nodeId !== nodeId) return;
        this.printers.updateStatus(p.printerId, p.status, p.at);
        if (p.status.state === "ready") this.onChange();
        return;
      }
      case "printer.capabilities": {
        const p = msg.p as Payload<"printer.capabilities">;
        const row = this.printers.get(p.printerId);
        if (row && row.nodeId === nodeId) this.printers.updateCapabilities(p.printerId, p);
        return;
      }
      case "job.accepted":
        return;
      case "job.rejected": {
        const p = msg.p as Payload<"job.rejected">;
        this.jobs.backToReady(p.attemptId, p.code, p.message);
        if (p.code === "printer_offline" || p.code === "not_attached") {
          const j = this.jobs.get(p.jobId);
          if (j)
            this.printers.updateStatus(
              j.printerId,
              {
                state: "offline",
                conditions: [{ code: "communication_error", severity: "error", message: p.message }],
              },
              new Date().toISOString(),
            );
        }
        this.onChange();
        return;
      }
      case "job.started":
        this.jobs.started((msg.p as Payload<"job.started">).attemptId);
        return;
      case "job.progress": {
        const p = msg.p as Payload<"job.progress">;
        this.jobs.progress(p.attemptId, p.labelsDone, p.confirmation);
        return;
      }
      case "job.completed": {
        const p = msg.p as Payload<"job.completed">;
        this.jobs.completed(p.attemptId, p);
        conn.ws.send(encodeMessage("ack", this.nextId(), {}, msg.id));
        this.onChange();
        return;
      }
      case "job.failed": {
        const p = msg.p as Payload<"job.failed">;
        this.jobs.failed(p.attemptId, p);
        conn.ws.send(encodeMessage("ack", this.nextId(), {}, msg.id));
        this.onChange();
        return;
      }
      case "job.canceled":
        this.jobs.canceledByNode((msg.p as Payload<"job.canceled">).attemptId);
        this.onChange();
        return;
      case "job.cancel_rejected":
        this.log.info({ nodeId, ...(msg.p as object) }, "cancel rejected (job already started)");
        return;
      case "settings.applied":
        this.onSettingsApplied(msg.p as Payload<"settings.applied">);
        return;
      case "settings.values": {
        const p = msg.p as Payload<"settings.values">;
        this.printers.setObservedSettings(p.printerId, p.values, p.at);
        return;
      }
      case "error":
        this.log.warn({ nodeId, ...(msg.p as object), re: msg.re }, "node reported error");
        return;
      case "ack":
        return;
      default:
        conn.ws.send(
          encodeMessage(
            "error",
            this.nextId(),
            { code: "unexpected_type", message: `${msg.t} wird vom Hub nicht erwartet` },
            msg.id,
          ),
        );
    }
  }

  close() {
    for (const c of this.conns.values()) {
      this.teardown(c, false);
      c.ws.close(1001, "hub shutdown");
    }
    this.conns.clear();
  }
}
