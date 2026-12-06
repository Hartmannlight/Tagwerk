// IPP Everywhere server (spec 9): own http(s).Server on TAGWERK_IPP_PORT, one queue per shared printer.
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync } from "node:fs";
import { unlink } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createGunzip, createInflate } from "node:zlib";
import { and, eq, inArray, max } from "drizzle-orm";
import { createBitmap } from "@tagwerk/render";
import { encodeMonoPng } from "@tagwerk/render/node";
import { schema } from "../../db/index.ts";
import { sha256 } from "../../lib/crypto.ts";
import { newId } from "../../lib/ids.ts";
import type { Hub } from "../../hub.ts";
import type { Principal } from "../auth/service.ts";
import type { JobRow, RasterJobOptions } from "../jobs/service.ts";
import type { PrinterRow } from "../printers/service.ts";
import {
  DOCUMENT_FORMATS,
  filterAttributes,
  jobAttributes,
  mediaName,
  parseMediaName,
  printerAttributes,
  type MediaEntry,
  type PrinterContext,
} from "./attributes.ts";
import {
  A,
  attr,
  decodeMessage,
  encodeMessage,
  first,
  group,
  IppIncomplete,
  IppParseError,
  member,
  Op,
  Status,
  Tag,
  type Collection,
  type IppAttribute,
  type IppMessage,
} from "./codec.ts";

export const MAX_REQUEST_BYTES = 50 * 1024 * 1024;
const PATH = /^\/ipp\/print\/([a-z0-9][a-z0-9-]*)(?:\/(\d+))?$/;
const PENDING_TTL_MS = 5 * 60_000;
const BASIC_CACHE_MS = 60_000;

class IppError extends Error {
  status: number;
  unsupported: IppAttribute[];
  constructor(status: number, message: string, unsupported: IppAttribute[] = []) {
    super(message);
    this.status = status;
    this.unsupported = unsupported;
  }
}

interface Req {
  msg: IppMessage;
  printer: PrinterRow;
  principal: Principal | null;
  /** requesting-user-name, or the authenticated user */
  user: string;
  host: string;
  /** document data following the attributes (written to a temp file for Print-Job/Send-Document) */
  body: AsyncIterable<Buffer>;
}

/** Create-Job without Send-Document yet (spec 9.2) */
interface PendingJob {
  printerId: string;
  ippJobId: number;
  createdAt: number;
  name: string;
  user: string;
  principal: Principal | null;
  options: RasterJobOptions;
  copies: number;
}

/** RFC 1918, RFC 4193, loopback, link-local (spec 9.6 `lan`) */
export function isPrivateAddress(ip: string): boolean {
  let a = ip.replace(/^::ffff:/i, "");
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number) as [number, number];
    return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  a = a.toLowerCase();
  return a === "::1" || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

export class IppServer {
  private hub: Hub;
  private server: http.Server | https.Server;
  private pending = new Map<string, PendingJob>();
  private basicCache = new Map<string, { principal: Principal; at: number }>();
  private tmpDir: string;
  readonly secure: boolean;

  constructor(hub: Hub) {
    this.hub = hub;
    this.secure = !!hub.tls;
    this.tmpDir = join(hub.config.dataDir, "tmp");
    mkdirSync(this.tmpDir, { recursive: true });
    const handler = (req: IncomingMessage, res: ServerResponse) => void this.handle(req, res);
    this.server = hub.tls ? https.createServer({ cert: hub.tls.cert, key: hub.tls.key }, handler) : http.createServer(handler);
    this.server.requestTimeout = 120_000;
  }

  listen(port: number, host = "0.0.0.0"): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        const a = this.server.address();
        resolve(typeof a === "object" && a ? a.port : port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((r) => {
      this.server.close(() => r());
      this.server.closeAllConnections?.();
    });
  }

  /** `ipp(s)://<host>:<port>/ipp/print/<slug>` – host from TAGWERK_PUBLIC_URL, else the request (spec 9.3) */
  printerUri(slug: string, reqHost?: string): string {
    return `${this.secure ? "ipps" : "ipp"}://${this.uriHost(reqHost)}:${this.port()}/ipp/print/${slug}`;
  }

  /** Studio base URL: TAGWERK_PUBLIC_URL, else the request host on the HTTP port */
  studioBase(reqHost?: string): string {
    if (this.hub.config.publicUrl) return this.hub.config.publicUrl.replace(/\/$/, "");
    return `${this.secure ? "https" : "http"}://${this.uriHost(reqHost)}:${this.hub.httpPort ?? this.hub.config.httpPort}`;
  }

  private uriHost(reqHost?: string): string {
    const host = this.hub.config.publicUrl ? new URL(this.hub.config.publicUrl).hostname : (reqHost ?? "localhost");
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  }

  port(): number {
    const a = this.server.address();
    return typeof a === "object" && a ? a.port : this.hub.config.ippPort;
  }

  // -------------------------------------------------------------------------------------------
  // HTTP layer

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (req.method === "GET" && url.pathname === "/") return this.index(res);
      if (req.method === "GET" && url.pathname === "/icon.png") {
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=86400" });
        return void res.end(ICON);
      }
      const m = PATH.exec(url.pathname);
      if (!m) return this.plain(res, 404, "Not Found");
      if (req.method !== "POST") return this.plain(res, 405, "Method Not Allowed", { Allow: "POST" });
      if (!(req.headers["content-type"] ?? "").startsWith("application/ipp"))
        return this.plain(res, 415, "Unsupported Media Type");
      const len = Number(req.headers["content-length"] ?? 0);
      if (len > MAX_REQUEST_BYTES) return this.plain(res, 413, "Payload Too Large");
      const printer = this.hub.printers.find(m[1]!);
      if (!printer || !printer.adopted || !printer.ippEnabled || printer.ippSlug !== m[1])
        return this.plain(res, 404, "Not Found");
      const principal = await this.access(req, printer);
      if (principal === "denied") return this.plain(res, 403, "Forbidden");
      if (principal === "auth")
        return this.plain(res, 401, "Unauthorized", { "WWW-Authenticate": 'Basic realm="Tagwerk", charset="UTF-8"' });
      const { msg, rest } = await this.readHeader(req);
      const reply = await this.operation(msg, rest, printer, principal, req.headers.host);
      this.hub.log.debug(
        { mod: "ipp", op: `0x${msg.code.toString(16).padStart(4, "0")}`, status: reply.code, printer: printer.ippSlug, ua: req.headers["user-agent"] },
        "ipp request",
      );
      const out = encodeMessage(reply);
      // drain whatever the operation did not consume
      req.resume();
      res.writeHead(200, { "Content-Type": "application/ipp", "Content-Length": out.length });
      res.end(out);
    } catch (e) {
      if (e instanceof TooLarge) return this.plain(res, 413, "Payload Too Large");
      if (e instanceof IppParseError || e instanceof IppIncomplete) return this.plain(res, 400, "Bad Request");
      this.hub.log.warn({ err: String((e as Error)?.stack ?? e), mod: "ipp" }, "ipp request failed");
      if (!res.headersSent) this.plain(res, 500, "Internal Server Error");
      else res.destroy();
    }
  }

  private plain(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}) {
    // read the rest of the request so the client does not see a reset while it is still sending
    res.req.resume();
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...headers });
    res.end(text);
  }

  private index(res: ServerResponse) {
    const studio = this.studioBase();
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><meta charset="utf-8"><title>Tagwerk IPP</title>` +
        `<p>Dies ist der IPP-Druckdienst von Tagwerk. Drucker werden im <a href="${esc(studio)}">Studio</a> freigegeben.</p>`,
    );
  }

  /** spec 9.6 access modes */
  private async access(req: IncomingMessage, p: PrinterRow): Promise<Principal | null | "denied" | "auth"> {
    if (p.ippAccess === "open") return null;
    if (p.ippAccess === "lan") return isPrivateAddress(req.socket.remoteAddress ?? "") ? null : "denied";
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Basic ")) return "auth";
    const raw = Buffer.from(h.slice(6), "base64").toString("utf8");
    const i = raw.indexOf(":");
    if (i < 0) return "auth";
    const key = sha256(raw);
    const hit = this.basicCache.get(key);
    let principal = hit && Date.now() - hit.at < BASIC_CACHE_MS ? hit.principal : null;
    if (!principal) {
      principal = await this.hub.auth.basicPrincipal(raw.slice(0, i), raw.slice(i + 1));
      if (!principal) return "auth";
      this.basicCache.set(key, { principal, at: Date.now() });
    }
    // role ≥ operator (kiosk may not print through the OS queue)
    if (principal.kind !== "user" || principal.user.role === "kiosk" || !principal.perms.has("print")) return "denied";
    return principal;
  }

  /** Reads until the attribute section is complete; the rest of the body stays readable. */
  private async readHeader(req: IncomingMessage): Promise<{ msg: IppMessage; rest: AsyncIterable<Buffer> }> {
    const it = req[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    let buf = Buffer.alloc(0);
    for (;;) {
      const n = await it.next();
      if (!n.done) buf = Buffer.concat([buf, n.value]);
      try {
        const { message, offset } = decodeMessage(buf);
        const head = buf.subarray(offset);
        const rest = (async function* () {
          if (head.length) yield head;
          for (;;) {
            const x = await it.next();
            if (x.done) return;
            yield x.value;
          }
        })();
        return { msg: message, rest };
      } catch (e) {
        if (!(e instanceof IppIncomplete) || n.done) throw e;
        if (buf.length > 1024 * 1024) throw new IppParseError("attribute section too large");
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Operations

  private async operation(
    msg: IppMessage,
    body: AsyncIterable<Buffer>,
    printer: PrinterRow,
    principal: Principal | null,
    hostHeader?: string,
  ): Promise<IppMessage> {
    const version = msg.version.major >= 2 ? { major: 2, minor: 0 } : { major: 1, minor: 1 };
    const reply = (status: number, groups: { tag: number; attributes: IppAttribute[] }[] = [], text?: string): IppMessage => ({
      version,
      code: status,
      requestId: msg.requestId,
      groups: [
        {
          tag: Tag.operation,
          attributes: [
            A.str(Tag.charset, "attributes-charset", "utf-8"),
            A.str(Tag.naturalLanguage, "attributes-natural-language", "de"),
            ...(text ? [A.text("status-message", text)] : []),
          ],
        },
        ...groups,
      ],
    });
    if (msg.version.major < 1 || msg.version.major > 2) return reply(Status.serverErrorVersionNotSupported);
    if (msg.requestId < 1) return reply(Status.clientErrorBadRequest, [], "request-id muss > 0 sein");
    const op = group(msg, Tag.operation);
    // RFC 8011 4.1.4: charset and natural language come first
    if (op?.attributes[0]?.name !== "attributes-charset" || op.attributes[1]?.name !== "attributes-natural-language")
      return reply(Status.clientErrorBadRequest, [], "attributes-charset/-natural-language fehlen");
    // RFC 8011 4.2: the target (printer-uri, or job-uri for job operations) is required
    if (first(op, "printer-uri") === undefined && first(op, "job-uri") === undefined)
      return reply(Status.clientErrorBadRequest, [], "printer-uri fehlt");
    const host = (hostHeader ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "") || "localhost";
    const userName = String(first(op, "requesting-user-name") ?? "") || "anonymous";
    const r: Req = {
      msg,
      printer,
      principal,
      user: principal?.kind === "user" ? principal.user.username : userName.slice(0, 100),
      host,
      body,
    };
    try {
      switch (msg.code) {
        case Op.getPrinterAttributes:
          return reply(Status.ok, [{ tag: Tag.printer, attributes: this.getPrinterAttributes(r) }]);
        case Op.validateJob:
          this.jobOptions(r);
          return reply(Status.ok);
        case Op.printJob:
          return reply(Status.ok, [{ tag: Tag.job, attributes: await this.printJob(r) }]);
        case Op.createJob:
          return reply(Status.ok, [{ tag: Tag.job, attributes: this.createJob(r) }]);
        case Op.sendDocument:
          return reply(Status.ok, [{ tag: Tag.job, attributes: await this.sendDocument(r) }]);
        case Op.getJobAttributes:
          return reply(Status.ok, [{ tag: Tag.job, attributes: this.getJobAttributes(r) }]);
        case Op.getJobs:
          return reply(Status.ok, this.getJobs(r).map((attributes) => ({ tag: Tag.job, attributes })));
        case Op.cancelJob:
          this.cancelJob(r);
          return reply(Status.ok);
        case Op.identifyPrinter:
          await this.identify(r);
          return reply(Status.ok);
        case Op.cancelMyJobs:
          return reply(Status.ok, this.cancelMyJobs(r).map((attributes) => ({ tag: Tag.job, attributes })));
        case Op.closeJob:
          this.closeJob(r);
          return reply(Status.ok);
        default:
          return reply(Status.serverErrorOperationNotSupported);
      }
    } catch (e) {
      if (e instanceof IppError)
        return reply(e.status, e.unsupported.length ? [{ tag: Tag.unsupported, attributes: e.unsupported }] : [], e.message);
      throw e;
    }
  }

  // ---- printer

  context(printer: PrinterRow, reqHost?: string): PrinterContext {
    const hub = this.hub;
    const dto = hub.printers.dto(printer);
    const caps = dto.capabilities;
    const headMm = Math.round(((caps.printWidthDots * 25.4) / caps.dpi) * 10) / 10;
    const roll = dto.loadedRoll;
    const ready: MediaEntry | null = roll
      ? {
          name: mediaName(roll.profile.name, roll.profile.widthMm, roll.profile.lengthMm ?? printer.continuousDefaultLengthMm),
          widthMm: roll.profile.widthMm,
          lengthMm: roll.profile.lengthMm,
        }
      : null;
    // only the loaded roll (D-151): print dialogs (Windows IPP class driver, Chrome) then offer exactly that size
    const supported: MediaEntry[] = ready ? [ready] : [];
    const fallback: MediaEntry = { name: mediaName("tagwerk", headMm, printer.continuousDefaultLengthMm), widthMm: headMm, lengthMm: printer.continuousDefaultLengthMm };
    if (!supported.length) supported.push(fallback);
    // default: fixed size (continuous rolls use the printer's default length, spec 9.3)
    const def: MediaEntry = ready ? { ...ready, lengthMm: ready.lengthMm ?? printer.continuousDefaultLengthMm } : fallback;
    const reasons: string[] = [];
    const st = dto.status;
    for (const c of st.conditions) {
      const k =
        c.code === "paper_out"
          ? "media-empty-error"
          : c.code === "ribbon_out"
            ? "marker-supply-empty-error"
            : c.code === "head_open" || c.code === "cover_open"
              ? "cover-open"
              : c.code === "paused"
                ? "paused"
                : null;
      if (k && !reasons.includes(k)) reasons.push(k);
    }
    if (printer.paused && !reasons.includes("paused")) reasons.push("paused");
    if (!dto.online || st.state === "offline") reasons.push("offline-report");
    if (!roll) reasons.push("media-needed");
    const stopped = !printer.enabled || printer.paused || !dto.online || st.state === "offline" || st.conditions.some((c) => c.severity === "error");
    const active = hub.db
      .select({ id: schema.jobs.id, state: schema.jobs.state })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.printerId, printer.id), inArray(schema.jobs.state, ["queued", "rendering", "ready", "dispatched", "printing", "held"])))
      .all();
    const make = printer.driver.startsWith("niimbot") ? "NIIMBOT" : printer.driver.startsWith("zebra") ? "Zebra" : "Tagwerk";
    const model = printer.model.replace(new RegExp(`^${make}\\s+`, "i"), "");
    return {
      printer,
      caps,
      ready,
      default: def,
      supported,
      printerUri: this.printerUri(printer.ippSlug, reqHost),
      secure: this.secure,
      studioUrl: `${this.studioBase(reqHost)}/printers/${printer.id}`,
      state: stopped ? 5 : active.some((j) => j.state === "printing" || j.state === "dispatched") ? 4 : 3,
      reasons,
      queued: active.length,
      upTime: this.upTime(),
      make,
      model,
      authBasic: printer.ippAccess === "basic",
      iconUri: `${this.secure ? "https" : "http"}://${this.uriHost(reqHost)}:${this.port()}/icon.png`,
      roll: roll ? { label: roll.label, remaining: roll.remainingQuantity, initial: roll.initialQuantity } : null,
      configChanged: new Date(printer.updatedAt),
      stateChanged: new Date(printer.statusAt ?? printer.updatedAt),
    };
  }

  private upTime(at = Date.now()) {
    return Math.max(1, Math.floor((at - this.hub.startedAt) / 1000));
  }

  private getPrinterAttributes(r: Req): IppAttribute[] {
    const op = group(r.msg, Tag.operation);
    const requested = attr(op, "requested-attributes")?.values.map((v) => String(v.value));
    return filterAttributes(printerAttributes(this.context(r.printer, r.host)), requested);
  }

  private async identify(r: Req) {
    const dto = this.hub.printers.dto(r.printer);
    const feed = (dto.actions as { id?: string }[]).find((a) => a.id === "feed");
    if (!feed || !r.printer.nodeId) return;
    await this.hub.gateway
      .request(r.printer.nodeId, "action.run", { actionId: newId("act"), printerId: r.printer.id, action: "feed", params: {} }, 15_000)
      .catch(() => {});
  }

  // ---- job creation

  /** Validates job template attributes (spec 9.2/9.5) → raster options. */
  private jobOptions(r: Req): { options: RasterJobOptions; copies: number; format: string | null; compression: string } {
    const op = group(r.msg, Tag.operation);
    const job = group(r.msg, Tag.job);
    const unsupported: IppAttribute[] = [];
    const format = (first(op, "document-format") as string | undefined) ?? null;
    if (format && !DOCUMENT_FORMATS.includes(format))
      throw new IppError(Status.clientErrorDocumentFormatNotSupported, `Format ${format} wird nicht unterstützt`, [A.mime("document-format", format)]);
    const compression = this.compression(op);
    const copies = Number(first(job, "copies") ?? 1);
    if (!Number.isInteger(copies) || copies < 1 || copies > 999) unsupported.push(A.int("copies", copies));
    const scaling = (first(job, "print-scaling") as string | undefined) ?? "auto";
    const queueDefault = r.printer.ippDefaultPolicy as RasterJobOptions["policy"];
    const policy: RasterJobOptions["policy"] =
      scaling === "fit" ? "fit" : scaling === "fill" ? "fill" : scaling === "none" ? "ignore" : queueDefault;
    const quality = Number(first(job, "print-quality") ?? 4);
    const dither: RasterJobOptions["dither"] =
      quality === 3 ? "threshold" : quality === 5 ? "floyd-steinberg" : (r.printer.ippDither as RasterJobOptions["dither"]);
    const orient = first(job, "orientation-requested") as number | undefined;
    // IPP: landscape = content rotated 90° counter-clockwise
    const rotate: RasterJobOptions["rotate"] = orient === 4 ? 270 : orient === 5 ? 90 : orient === 6 ? 180 : orient === 3 ? 0 : "auto";
    // media wish (used only without a loaded roll)
    let mediaMm: RasterJobOptions["mediaMm"];
    const col = first(job, "media-col") as Collection | undefined;
    const size = col ? (member(col, "media-size")?.values[0]?.value as Collection | undefined) : undefined;
    const x = size ? Number(member(size, "x-dimension")?.values[0]?.value) : NaN;
    const y = size ? Number(member(size, "y-dimension")?.values[0]?.value) : NaN;
    if (x > 0 && y > 0) mediaMm = { widthMm: x / 100, lengthMm: y / 100 };
    else {
      const media = first(job, "media") as string | undefined;
      const parsed = media ? parseMediaName(media) : null;
      if (parsed) mediaMm = parsed;
    }
    const ranges = attr(job, "page-ranges")?.values.map((v) => v.value as { lower: number; upper: number });
    if (ranges?.some((x) => !x || x.lower < 1 || x.upper < x.lower)) unsupported.push(attr(job, "page-ranges")!);
    const pageRanges = ranges?.map((x) => [x.lower, x.upper] as [number, number]);
    if (unsupported.length) throw new IppError(Status.clientErrorAttributesOrValuesNotSupported, "Attributwerte nicht unterstützt", unsupported);
    return {
      options: { policy, dither, rotate, mediaMm, pageRanges, confirmWarnings: false, ippUser: r.user },
      copies,
      format: format === "application/octet-stream" ? null : format,
      compression,
    };
  }

  private compression(op: ReturnType<typeof group>): string {
    const c = (first(op, "compression") as string | undefined) ?? "none";
    if (c !== "none" && c !== "gzip" && c !== "deflate")
      throw new IppError(Status.clientErrorCompressionNotSupported, "Kompression nicht unterstützt", [A.kw("compression", c)]);
    return c;
  }

  private nextIppJobId(printerId: string): number {
    const row = this.hub.db
      .select({ m: max(schema.ippJobs.ippJobId) })
      .from(schema.ippJobs)
      .where(eq(schema.ippJobs.printerId, printerId))
      .get();
    let id = (row?.m ?? 0) + 1;
    for (const p of this.pending.values()) if (p.printerId === printerId && p.ippJobId >= id) id = p.ippJobId + 1;
    return id;
  }

  private checkAccepting(r: Req) {
    if (!r.printer.enabled) throw new IppError(Status.serverErrorNotAcceptingJobs, "Drucker ist deaktiviert");
  }

  /** Streams the document (optionally gzip) into <dataDir>/tmp and moves it into the blob store. */
  private async storeDocument(body: AsyncIterable<Buffer>, compression: string): Promise<{ blob: string; bytes: number }> {
    const tmp = join(this.tmpDir, `ipp-${randomUUID()}`);
    let bytes = 0;
    const counted = Readable.from(
      (async function* () {
        for await (const c of body) {
          bytes += c.length;
          if (bytes > MAX_REQUEST_BYTES) throw new TooLarge();
          yield c;
        }
      })(),
    );
    try {
      if (compression === "gzip") await pipeline(counted, createGunzip(), createWriteStream(tmp));
      else if (compression === "deflate") await pipeline(counted, createInflate(), createWriteStream(tmp));
      else await pipeline(counted, createWriteStream(tmp));
    } catch (e) {
      await unlink(tmp).catch(() => {});
      if (e instanceof TooLarge) throw e;
      throw new IppError(Status.clientErrorDocumentFormatError, "Dokumentdaten unvollständig oder beschädigt");
    }
    if (bytes === 0) {
      await unlink(tmp).catch(() => {});
      throw new IppError(Status.clientErrorBadRequest, "Dokument fehlt");
    }
    return { blob: await this.hub.blobs.putFile(tmp), bytes };
  }

  private createHubJob(
    r: Req,
    p: { name: string; options: RasterJobOptions; copies: number; blob: string; format: string | null; ippJobId: number; principal: Principal | null; user: string },
  ): JobRow {
    const job = this.hub.jobs.createRaster({
      printer: r.printer,
      blob: p.blob,
      mime: p.format,
      title: p.name,
      copies: p.copies,
      source: "ipp",
      userId: p.principal?.kind === "user" ? p.principal.id : null,
      apiKeyId: null,
      userName: p.principal?.kind === "user" ? p.principal.user.displayName : `ipp:${p.user}`,
      options: p.options,
    });
    this.hub.db.insert(schema.ippJobs).values({ printerId: r.printer.id, ippJobId: p.ippJobId, jobId: job.id }).run();
    return job;
  }

  private jobName(r: Req): string {
    const op = group(r.msg, Tag.operation);
    return String(first(op, "job-name") ?? first(op, "document-name") ?? "IPP-Druck").slice(0, 200) || "IPP-Druck";
  }

  private async printJob(r: Req): Promise<IppAttribute[]> {
    this.checkAccepting(r);
    const o = this.jobOptions(r);
    const { blob } = await this.storeDocument(r.body, o.compression);
    const ippJobId = this.nextIppJobId(r.printer.id);
    const name = this.jobName(r);
    const job = this.createHubJob(r, { ...o, name, blob, ippJobId, principal: r.principal, user: r.user });
    return this.jobAttrs(r, ippJobId, job, name, r.user).slice(0, 8);
  }

  private createJob(r: Req): IppAttribute[] {
    this.checkAccepting(r);
    const o = this.jobOptions(r);
    this.prunePending();
    const ippJobId = this.nextIppJobId(r.printer.id);
    const name = this.jobName(r);
    this.pending.set(`${r.printer.id}:${ippJobId}`, {
      printerId: r.printer.id,
      ippJobId,
      createdAt: Date.now(),
      name,
      user: r.user,
      principal: r.principal,
      options: o.options,
      copies: o.copies,
    });
    return this.jobAttrs(r, ippJobId, null, name, r.user, Date.now()).slice(0, 8);
  }

  private async sendDocument(r: Req): Promise<IppAttribute[]> {
    const op = group(r.msg, Tag.operation);
    const ippJobId = this.jobIdOf(r);
    const key = `${r.printer.id}:${ippJobId}`;
    const p = this.pending.get(key);
    if (!p) {
      if (this.mapped(r.printer.id, ippJobId))
        throw new IppError(Status.serverErrorMultipleDocumentJobsNotSupported, "Nur ein Dokument pro Job");
      throw new IppError(Status.clientErrorNotFound, "Job nicht gefunden");
    }
    this.mayTouch(r, p.user, p.principal?.kind === "user" ? p.principal.id : null);
    const last = first(op, "last-document");
    if (typeof last !== "boolean") throw new IppError(Status.clientErrorBadRequest, "last-document fehlt");
    if (!last) throw new IppError(Status.serverErrorMultipleDocumentJobsNotSupported, "last-document muss true sein");
    const format = (first(op, "document-format") as string | undefined) ?? null;
    if (format && !DOCUMENT_FORMATS.includes(format))
      throw new IppError(Status.clientErrorDocumentFormatNotSupported, `Format ${format} wird nicht unterstützt`, [A.mime("document-format", format)]);
    const compression = this.compression(op);
    this.pending.delete(key);
    const { blob } = await this.storeDocument(r.body, compression);
    const job = this.createHubJob(r, {
      name: p.name,
      options: p.options,
      copies: p.copies,
      blob,
      format: format === "application/octet-stream" ? null : format,
      ippJobId,
      principal: p.principal,
      user: p.user,
    });
    return this.jobAttrs(r, ippJobId, job, p.name, p.user).slice(0, 8);
  }

  private prunePending() {
    const now = Date.now();
    for (const [k, p] of this.pending) if (now - p.createdAt > PENDING_TTL_MS) this.pending.delete(k);
  }

  // ---- job queries

  private jobIdOf(r: Req): number {
    const op = group(r.msg, Tag.operation);
    const id = first(op, "job-id");
    if (typeof id === "number") return id;
    const uri = first(op, "job-uri");
    const m = typeof uri === "string" ? /\/(\d+)$/.exec(uri) : null;
    if (m) return Number(m[1]);
    throw new IppError(Status.clientErrorBadRequest, "job-id fehlt");
  }

  private mapped(printerId: string, ippJobId: number) {
    return this.hub.db
      .select()
      .from(schema.ippJobs)
      .where(and(eq(schema.ippJobs.printerId, printerId), eq(schema.ippJobs.ippJobId, ippJobId)))
      .get();
  }

  private ippUserOf(j: JobRow): string {
    return (j.rasterOptions as { ippUser?: string } | null)?.ippUser ?? "anonymous";
  }

  private jobAttrs(r: Req, ippJobId: number, j: JobRow | null, name: string, user: string, createdAt?: number): IppAttribute[] {
    const started = this.hub.startedAt;
    return jobAttributes(ippJobId, j, {
      printerUri: this.printerUri(r.printer.ippSlug, r.host),
      moreInfo: j ? `${this.studioBase(r.host)}/jobs/${j.id}` : `${this.studioBase(r.host)}/printers/${r.printer.id}`,
      createdAt: createdAt ? new Date(createdAt).toISOString() : undefined,
      name,
      user,
      upTime: (iso) => (iso ? Math.max(1, Math.floor((Date.parse(iso) - started) / 1000)) : null),
    });
  }

  private getJobAttributes(r: Req): IppAttribute[] {
    const ippJobId = this.jobIdOf(r);
    const op = group(r.msg, Tag.operation);
    const requested = attr(op, "requested-attributes")?.values.map((v) => String(v.value));
    const p = this.pending.get(`${r.printer.id}:${ippJobId}`);
    let attrs: IppAttribute[];
    if (p) attrs = this.jobAttrs(r, ippJobId, null, p.name, p.user, p.createdAt);
    else {
      const m = this.mapped(r.printer.id, ippJobId);
      const j = m ? this.hub.jobs.get(m.jobId) : undefined;
      if (!j) throw new IppError(Status.clientErrorNotFound, "Job nicht gefunden");
      attrs = this.jobAttrs(r, ippJobId, j, j.title, this.ippUserOf(j));
    }
    if (!requested?.length || requested.includes("all") || requested.includes("job-description") || requested.includes("job-status")) return attrs;
    return attrs.filter((a) => requested.includes(a.name));
  }

  private getJobs(r: Req): IppAttribute[][] {
    const op = group(r.msg, Tag.operation);
    const which = (first(op, "which-jobs") as string | undefined) ?? "not-completed";
    if (which !== "completed" && which !== "not-completed")
      throw new IppError(Status.clientErrorAttributesOrValuesNotSupported, "which-jobs nicht unterstützt", [A.kw("which-jobs", which)]);
    const limit = Math.min(500, Number(first(op, "limit") ?? 100) || 100);
    const mine = first(op, "my-jobs") === true;
    const jobIds = attr(op, "job-ids")?.values.map((v) => Number(v.value));
    const requested = attr(op, "requested-attributes")?.values.map((v) => String(v.value)) ?? ["job-id", "job-uri"];
    const done = ["completed", "failed", "unknown", "canceled"];
    const rows = this.hub.db
      .select({ ipp: schema.ippJobs.ippJobId, job: schema.jobs })
      .from(schema.ippJobs)
      .innerJoin(schema.jobs, eq(schema.jobs.id, schema.ippJobs.jobId))
      .where(eq(schema.ippJobs.printerId, r.printer.id))
      .all()
      .filter((x) => (which === "completed" ? done.includes(x.job.state) : !done.includes(x.job.state)))
      .filter((x) => !mine || this.ippUserOf(x.job) === r.user)
      .filter((x) => !jobIds || jobIds.includes(x.ipp))
      .sort((a, b) => b.ipp - a.ipp)
      .slice(0, limit);
    const all = requested.includes("all") || requested.includes("job-description") || requested.includes("job-status");
    const out = rows.map((x) => this.jobAttrs(r, x.ipp, x.job, x.job.title, this.ippUserOf(x.job)));
    if (which === "not-completed" && !jobIds)
      for (const p of this.pending.values())
        if (p.printerId === r.printer.id && (!mine || p.user === r.user)) out.unshift(this.jobAttrs(r, p.ippJobId, null, p.name, p.user, p.createdAt));
    return out.map((a) => (all ? a : a.filter((x) => requested.includes(x.name))));
  }

  /** Owner (IPP user or authenticated user) or jobs:manage (RFC 8011 job owner rule). */
  private mayTouch(r: Req, user: string, userId: string | null) {
    if (r.principal?.perms.has("jobs:manage")) return;
    if (r.principal?.kind === "user" ? r.principal.id === userId || r.principal.user.username === user : r.user === user) return;
    throw new IppError(Status.clientErrorForbidden, "Nur der Auftraggeber darf den Job ändern");
  }

  /** Cancel-My-Jobs (PWG 5100.11): all not-completed jobs of the requesting user, optionally `job-ids` */
  private cancelMyJobs(r: Req): IppAttribute[][] {
    const op = group(r.msg, Tag.operation);
    const ids = attr(op, "job-ids")?.values.map((v) => Number(v.value));
    const out: IppAttribute[][] = [];
    for (const [k, p] of this.pending)
      if (p.printerId === r.printer.id && p.user === r.user && (!ids || ids.includes(p.ippJobId))) {
        this.pending.delete(k);
        out.push([A.int("job-id", p.ippJobId), A.uri("job-uri", `${this.printerUri(r.printer.ippSlug, r.host)}/${p.ippJobId}`)]);
      }
    const rows = this.hub.db
      .select({ ipp: schema.ippJobs.ippJobId, job: schema.jobs })
      .from(schema.ippJobs)
      .innerJoin(schema.jobs, eq(schema.jobs.id, schema.ippJobs.jobId))
      .where(eq(schema.ippJobs.printerId, r.printer.id))
      .all()
      .filter((x) => ["held", "queued", "rendering", "ready", "dispatched"].includes(x.job.state))
      .filter((x) => this.ippUserOf(x.job) === r.user && (!ids || ids.includes(x.ipp)));
    for (const x of rows) {
      try {
        this.hub.jobs.cancel(SYSTEM, x.job.id);
        out.push([A.int("job-id", x.ipp), A.uri("job-uri", `${this.printerUri(r.printer.ippSlug, r.host)}/${x.ipp}`)]);
      } catch {
        /* already printing */
      }
    }
    return out;
  }

  /** Close-Job (PWG 5100.11): a created job without document is aborted; with a document nothing happens */
  private closeJob(r: Req) {
    const ippJobId = this.jobIdOf(r);
    const key = `${r.printer.id}:${ippJobId}`;
    const p = this.pending.get(key);
    if (p) {
      this.mayTouch(r, p.user, p.principal?.kind === "user" ? p.principal.id : null);
      this.pending.delete(key);
      return;
    }
    if (!this.mapped(r.printer.id, ippJobId)) throw new IppError(Status.clientErrorNotFound, "Job nicht gefunden");
  }

  private cancelJob(r: Req) {
    const ippJobId = this.jobIdOf(r);
    const key = `${r.printer.id}:${ippJobId}`;
    const p = this.pending.get(key);
    if (p) {
      this.mayTouch(r, p.user, p.principal?.kind === "user" ? p.principal.id : null);
      this.pending.delete(key);
      return;
    }
    const m = this.mapped(r.printer.id, ippJobId);
    const j = m ? this.hub.jobs.get(m.jobId) : undefined;
    if (!j) throw new IppError(Status.clientErrorNotFound, "Job nicht gefunden");
    this.mayTouch(r, this.ippUserOf(j), j.userId);
    try {
      this.hub.jobs.cancel(SYSTEM, j.id);
    } catch (e) {
      throw new IppError(Status.clientErrorNotPossible, (e as Error).message);
    }
  }
}

class TooLarge extends Error {}

/** printer-icons: a 128 × 128 label outline (1 bit) */
const ICON = (() => {
  const b = createBitmap(128, 128, 203);
  for (let y = 0; y < 128; y++)
    for (let x = 0; x < 128; x++) {
      const inLabel = x >= 16 && x < 112 && y >= 32 && y < 96;
      const edge = inLabel && (x < 22 || x >= 106 || y < 38 || y >= 90);
      const lines = inLabel && x >= 32 && x < 96 && ((y >= 50 && y < 56) || (y >= 64 && y < 70) || (y >= 78 && y < 82 && x < 72));
      if (edge || lines) b.data[y * b.stride + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  return encodeMonoPng(b);
})();

/** IPP acts on behalf of the queue after its own owner check */
const SYSTEM: Principal = {
  kind: "user",
  id: "ipp",
  name: "IPP",
  user: { id: "ipp", username: "ipp", displayName: "IPP", role: "admin", locale: "de", defaultPrinterId: null },
  perms: new Set(["jobs:manage"]),
  sessionHash: "",
};
