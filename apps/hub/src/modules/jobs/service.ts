// Jobs: creation, holds, counters, rendering to artifacts, state machine, ledger (spec 5.3–5.6, 4.9).
import { deflateRawSync } from "node:zlib";
import { and, asc, desc, eq, gte, inArray, like, lt, lte, or, sql, type SQL } from "drizzle-orm";
import {
  canonicalJson,
  designSize,
  parseDocument,
  previewSize,
  resolveSize,
  validateData,
  validateDocument,
  type Builtins,
  type Diagnostic,
  type LabelDocument,
  type ResolvedSize,
} from "@tagwerk/label-format";
import type { Payload } from "@tagwerk/protocol";
import { ENGINE_VERSION, type RenderContext } from "@tagwerk/render";
import { decodeMonoPng } from "@tagwerk/render/node";
import type { BlobStore } from "../../blobs.ts";
import type { Config } from "../../config.ts";
import { schema, type Db } from "../../db/index.ts";
import type { JobState } from "../../db/schema.ts";
import { sha256 } from "../../lib/crypto.ts";
import { AppError, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId, nowIso, shortJobId } from "../../lib/ids.ts";
import { decodeCursor, encodeCursor, type Page } from "../../lib/pagination.ts";
import type { AssetService } from "../assets/service.ts";
import type { Principal } from "../auth/service.ts";
import { CounterService, counterRefs } from "../counters/service.ts";
import type { EventBus } from "../events/bus.ts";
import type { MediaService } from "../media/service.ts";
import type { Route, TargetService } from "../targets/service.ts";
import type { PrinterRow, PrinterService } from "../printers/service.ts";
import type { RenderPool } from "../render/pool.ts";
import type { SettingsService } from "../settings/service.ts";
import type { TemplateService } from "../templates/service.ts";
import type { PrintBody, RenderBody } from "./schemas.ts";

export type JobRow = typeof schema.jobs.$inferSelect;
export type AttemptRow = typeof schema.jobAttempts.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface ArtifactManifest {
  engineVersion: string;
  dpi: number;
  labels: {
    index: number;
    recordIndex: number;
    copyIndex: number;
    pageId: string;
    blob: string;
    widthDots: number;
    heightDots: number;
  }[];
  diagnostics: Diagnostic[];
}

/** Persisted in jobs.render_context: everything needed to (re-)render deterministically. */
export interface StoredRenderContext {
  size: ResolvedSize;
  dpi: number;
  locale: "de" | "en";
  timeZone: string;
  calibration: { offsetXMm: number; offsetYMm: number };
  outputRotation: 0 | 90 | 180 | 270;
  media: { widthMm: number; lengthMm: number | null; printWidthDots: number; alignment?: "left" | "center" };
  mediaHint: { sensing: "gap" | "mark" | "continuous"; widthMm: number; lengthMm: number | null };
  mediaProfileId: string | null;
  mediaName: string;
  printerName: string;
  userName: string;
  now: string;
  /** counter values per print unit (record × copy) */
  counters: Record<string, string>[];
  pages: number;
  /** label length for endless media / ledger length_mm */
  labelLengthMm: number;
}

/** jobs.raster_options of kind=raster (spec 4.8, 9.5) */
export interface RasterJobOptions {
  policy: "fit" | "fill" | "hold" | "ignore";
  dither: "auto" | "threshold" | "floyd-steinberg" | "atkinson";
  rotate: "auto" | 0 | 90 | 180 | 270;
  /** media requested by the client when no roll is loaded (IPP media-col) */
  mediaMm?: { widthMm: number; lengthMm: number };
  confirmWarnings: boolean;
  /** IPP page-ranges (1-based, inclusive) */
  pageRanges?: [number, number][];
  /** IPP requesting-user-name (job owner for Get-Jobs my-jobs / Cancel-Job) */
  ippUser?: string;
}

export interface RasterJobInput {
  printer: PrinterRow;
  blob: string;
  mime: string | null;
  title: string;
  copies: number;
  source: "ipp" | "api";
  userId: string | null;
  apiKeyId: string | null;
  userName: string;
  options: RasterJobOptions;
}

/** documents rastered per job at most (spec 4.8) */
export const MAX_RASTER_PAGES = 50;
const NL = "\n";

export interface JobDto {
  id: string;
  state: JobState;
  title: string;
  source: JobRow["source"];
  holdReason: string | null;
  holdDetails: Record<string, unknown> | null;
  printer: { id: string; name: string };
  templateId: string | null;
  templateVersion: number | null;
  labelCount: number;
  labelsDone: number;
  copies: number;
  createdAt: string;
  finishedAt: string | null;
  diagnostics: Diagnostic[];
  errorCode: string | null;
  errorMessage: string | null;
  reprintOf: string | null;
  userId: string | null;
  apiKeyId: string | null;
  hasArtifact: boolean;
  /** label set (D-169) */
  batchId: string | null;
  batchIndex: number | null;
  links: { self: string; events: string; labels: string | null };
}

const ACTIVE: JobState[] = ["dispatched", "printing"];

function principalScope(p: Principal) {
  return p.kind === "user" ? `user:${p.id}` : `api_key:${p.id}`;
}

export interface Offer {
  nodeId: string;
  attemptId: string;
  offer: Payload<"job.offer">;
  /** deflate-raw compressed 1-bit rows, or the raw bytes (`identity`) of a raw job */
  pages: { hash: string; data: Uint8Array; encoding?: "deflate-raw" | "identity" }[];
}

/** drivers that take raw ZPL unchanged (spec 8: Zebra; the virtual printer stores it as a text file) */
export const supportsRaw = (driver: string) => driver.startsWith("zebra") || driver === "virtual";

export class JobService {
  private db: Db;
  private bus: EventBus;
  private blobs: BlobStore;
  private templates: TemplateService;
  private printers: PrinterService;
  private media: MediaService;
  private counters: CounterService;
  private settings: SettingsService;
  private assets: AssetService;
  private pool: RenderPool;
  private targets: TargetService | undefined;
  private config: Pick<Config, "maxLabelsPerJob" | "unknownTimeoutSec">;
  private rendering = new Set<string>();
  private unknownTimers = new Map<string, NodeJS.Timeout>();
  /** dispatcher kick */
  onReady: () => void = () => {};
  /** gateway hook to deliver job.cancel */
  sendCancel: (nodeId: string, jobId: string, attemptId: string) => boolean = () => false;

  constructor(deps: {
    db: Db;
    bus: EventBus;
    blobs: BlobStore;
    templates: TemplateService;
    printers: PrinterService;
    media: MediaService;
    counters: CounterService;
    settings: SettingsService;
    assets: AssetService;
    pool: RenderPool;
    targets?: TargetService;
    config: Pick<Config, "maxLabelsPerJob" | "unknownTimeoutSec">;
  }) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.blobs = deps.blobs;
    this.templates = deps.templates;
    this.printers = deps.printers;
    this.media = deps.media;
    this.counters = deps.counters;
    this.settings = deps.settings;
    this.assets = deps.assets;
    this.pool = deps.pool;
    this.targets = deps.targets;
    this.config = deps.config;
  }

  // -------------------------------------------------------------------------------------------
  // Queries / DTO

  get(id: string): JobRow | undefined {
    return this.db.select().from(schema.jobs).where(eq(schema.jobs.id, id)).get();
  }

  attempts(jobId: string): AttemptRow[] {
    return this.db
      .select()
      .from(schema.jobAttempts)
      .where(eq(schema.jobAttempts.jobId, jobId))
      .orderBy(asc(schema.jobAttempts.attemptNo))
      .all();
  }

  dto(j: JobRow): JobDto {
    const p = this.printers.get(j.printerId);
    return {
      id: j.id,
      state: j.state,
      title: j.title,
      source: j.source,
      holdReason: j.holdReason,
      holdDetails: j.holdDetails ?? null,
      printer: { id: j.printerId, name: p?.name ?? "?" },
      templateId: j.templateId,
      templateVersion: j.templateVersion,
      labelCount: j.labelCount,
      labelsDone: j.labelsDone,
      copies: j.copies,
      createdAt: j.createdAt,
      finishedAt: j.finishedAt,
      diagnostics: j.diagnostics as Diagnostic[],
      errorCode: j.errorCode,
      errorMessage: j.errorMessage,
      reprintOf: j.reprintOf,
      userId: j.userId,
      apiKeyId: j.apiKeyId,
      hasArtifact: !!j.artifactManifest,
      batchId: j.batchId ?? null,
      batchIndex: j.batchIndex ?? null,
      links: {
        self: `/api/v1/jobs/${j.id}`,
        events: `/api/v1/events?types=job`,
        labels: j.artifactManifest ? `/api/v1/jobs/${j.id}/labels/0.png` : null,
      },
    };
  }

  canSee(p: Principal, j: Pick<JobRow, "userId" | "apiKeyId">): boolean {
    if (p.perms.has("jobs:manage")) return true;
    return p.kind === "user" ? j.userId === p.id : j.apiKeyId === p.id;
  }

  requireVisible(p: Principal, id: string): JobRow {
    const j = this.get(id);
    if (!j || !this.canSee(p, j)) throw notFound("Job");
    return j;
  }

  list(
    p: Principal,
    f: {
      state?: string;
      printer?: string;
      source?: string;
      template?: string;
      mine?: boolean;
      from?: string;
      to?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    },
  ): Page<JobDto> {
    const conds: SQL[] = [];
    if (!p.perms.has("jobs:manage") || f.mine)
      conds.push(p.kind === "user" ? eq(schema.jobs.userId, p.id) : eq(schema.jobs.apiKeyId, p.id));
    if (f.state) conds.push(inArray(schema.jobs.state, f.state.split(",") as JobState[]));
    if (f.printer) conds.push(eq(schema.jobs.printerId, f.printer));
    if (f.source) conds.push(inArray(schema.jobs.source, f.source.split(",") as JobRow["source"][]));
    if (f.template) conds.push(eq(schema.jobs.templateId, f.template));
    if (f.from) conds.push(gte(schema.jobs.createdAt, f.from));
    if (f.to) conds.push(lte(schema.jobs.createdAt, f.to));
    if (f.q) conds.push(or(like(schema.jobs.title, `%${f.q}%`), like(schema.jobs.id, `%${f.q}%`))!);
    const cur = decodeCursor<{ c: string; i: string }>(f.cursor);
    if (cur)
      conds.push(
        or(
          lt(schema.jobs.createdAt, cur.c),
          and(eq(schema.jobs.createdAt, cur.c), lt(schema.jobs.id, cur.i)),
        )!,
      );
    const limit = f.limit ?? 50;
    const rows = this.db
      .select()
      .from(schema.jobs)
      .where(and(...conds))
      .orderBy(desc(schema.jobs.createdAt), desc(schema.jobs.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map((j) => this.dto(j)),
      nextCursor: rows.length > limit && last ? encodeCursor({ c: last.createdAt, i: last.id }) : null,
    };
  }

  manifest(j: Pick<JobRow, "artifactManifest">): ArtifactManifest | null {
    if (!j.artifactManifest || !this.blobs.has(j.artifactManifest)) return null;
    return JSON.parse(this.blobs.getSync(j.artifactManifest).toString("utf8")) as ArtifactManifest;
  }

  labelPng(j: JobRow, index: number): Buffer {
    const m = this.manifest(j);
    const l = m?.labels[index];
    if (!l) throw notFound("Etikett");
    return this.blobs.getSync(l.blob);
  }

  private emit(type: "job.created" | "job.updated", id: string) {
    const j = this.get(id);
    if (j) this.bus.emit(type, this.dto(j) as unknown as Record<string, unknown>);
  }

  private setState(tx: Pick<Db, "update"> | Db, id: string, state: JobState, extra: Partial<JobRow> = {}) {
    tx.update(schema.jobs)
      .set({ state, ...extra })
      .where(eq(schema.jobs.id, id))
      .run();
  }

  // -------------------------------------------------------------------------------------------
  // Creation

  private resolveDocument(body: { template?: string; document?: unknown }) {
    if (body.template) {
      const r = this.templates.resolveRef(body.template);
      return {
        doc: r.document,
        templateId: r.template.id,
        templateVersion: r.version,
        inline: false,
        name: r.template.name,
      };
    }
    const parsed = parseDocument(body.document);
    if (!parsed.ok)
      throw new AppError(422, "validation_failed", "Dokument ungültig", { diagnostics: parsed.diagnostics });
    return {
      doc: parsed.doc,
      templateId: null,
      templateVersion: null,
      inline: true,
      name: parsed.doc.meta?.name ?? "Etikett",
    };
  }

  private validate(doc: LabelDocument, records: Record<string, unknown>[]) {
    const docDiags = validateDocument(doc).filter((d) => d.severity === "error");
    if (docDiags.length)
      throw new AppError(422, "validation_failed", "Dokument ungültig", { diagnostics: docDiags });
    const dataDiags: Diagnostic[] = [];
    records.forEach((r, i) => {
      for (const d of validateData(doc, r))
        dataDiags.push({ ...d, details: { ...(d.details ?? {}), record: i } });
    });
    const errors = dataDiags.filter((d) => d.severity === "error");
    if (errors.length)
      throw new AppError(422, "validation_failed", errors[0]!.message, {
        diagnostics: errors,
        errors: errors.map((e) => ({
          path: `records[${(e.details as { record: number }).record}].${e.field}`,
          code: e.code,
          message: e.message,
        })),
      });
  }

  resolvePrinter(principal: Principal, ref?: string, target?: string): PrinterRow {
    let p: PrinterRow | undefined;
    if (target) return this.route(principal, target).printer;
    if (ref) {
      p = this.printers.find(ref);
      if (!p || !p.adopted) throw notFound(`Drucker "${ref}"`);
    } else {
      const uid = principal.kind === "user" ? principal.user.defaultPrinterId : null;
      p = (uid ? this.printers.find(uid) : undefined) ?? this.printers.defaultPrinter();
      if (!p)
        throw new AppError(422, "no_printer", "Kein Drucker angegeben und kein Standarddrucker gesetzt");
    }
    if (principal.kind === "api_key") {
      // spec 12: keys limited to printers/targets print only there; a key limited to targets only uses targets
      if (principal.printerIds ? !principal.printerIds.includes(p.id) : principal.targetIds !== null)
        throw forbidden("API-Key darf diesen Drucker nicht verwenden");
    }
    return p;
  }

  /** Target routing (spec 5.4) with the key's target restriction (spec 12). */
  route(principal: Principal, target: string): Route {
    if (!this.targets) throw new AppError(422, "no_printer_for_target", "Ziele sind nicht verfügbar");
    const r = this.targets.route(target);
    if (principal.kind === "api_key" && principal.targetIds && !principal.targetIds.includes(r.target.id))
      throw forbidden("API-Key darf dieses Ziel nicht verwenden");
    return r;
  }

  /** Builds the render context for a printer (spec 3.8 size resolution against the loaded roll). */
  buildContext(
    doc: LabelDocument,
    printer: PrinterRow,
    policy: "hold" | "fit" | "fill" | "ignore",
    base: { userName: string; now: string; counters: Record<string, string>[] },
  ): { ctx: StoredRenderContext } | { mismatch: Record<string, unknown> } {
    const caps = this.printers.capabilities(printer);
    const roll = printer.loadedRollId ? this.media.roll(printer.loadedRollId) : undefined;
    const prof = roll ? this.media.profile(roll.profileId) : undefined;
    const s = this.settings.get();
    let size: ResolvedSize;
    let media: StoredRenderContext["media"];
    let mediaHint: StoredRenderContext["mediaHint"];
    if (prof) {
      const r = resolveSize(doc, { widthMm: prof.widthMm, lengthMm: prof.lengthMm }, policy);
      if (!r.ok) return { mismatch: { ...r.details, mediaProfileId: prof.id, mediaName: prof.name } };
      size = r.size;
      media = { widthMm: prof.widthMm, lengthMm: prof.lengthMm, printWidthDots: caps.printWidthDots, alignment: caps.mediaAlignment };
      mediaHint = { sensing: prof.sensing, widthMm: prof.widthMm, lengthMm: prof.lengthMm };
    } else {
      // D-103: without a loaded roll the design size is used unchanged (no mismatch check possible)
      size = previewSize(doc);
      const d = designSize(doc);
      media = { widthMm: d.widthMm, lengthMm: d.heightMm, printWidthDots: caps.printWidthDots, alignment: caps.mediaAlignment };
      mediaHint = { sensing: "gap", widthMm: d.widthMm, lengthMm: d.heightMm };
    }
    return {
      ctx: {
        size,
        dpi: caps.dpi,
        locale: s.locale,
        timeZone: s.timeZone,
        calibration: { offsetXMm: printer.calibrationOffsetXMm, offsetYMm: printer.calibrationOffsetYMm },
        outputRotation: (printer.outputRotation as 0 | 90 | 180 | 270) ?? 0,
        media,
        mediaHint,
        mediaProfileId: prof?.id ?? null,
        mediaName: prof?.name ?? "",
        printerName: printer.name,
        userName: base.userName,
        now: base.now,
        counters: base.counters,
        pages: doc.pages.length,
        labelLengthMm: size.outputHeightMm,
      },
    };
  }

  private renderContextFor(
    stored: StoredRenderContext,
    jobId: string,
    unit: number,
    recordIndex: number,
    copyIndex: number,
    records: number,
    copies: number,
    data: Record<string, unknown>,
  ): RenderContext {
    const builtins: Builtins = {
      now: stored.now,
      copy: { index: copyIndex + 1, count: copies },
      record: { index: recordIndex + 1, count: records },
      counter: stored.counters[unit] ?? {},
      printer: { name: stored.printerName },
      media: { name: stored.mediaName },
      user: { name: stored.userName },
      job: { id: shortJobId(jobId) },
    };
    void data;
    return {
      size: stored.size,
      dpi: stored.dpi,
      locale: stored.locale,
      timeZone: stored.timeZone,
      builtins,
      calibration: stored.calibration,
      outputRotation: stored.outputRotation,
      media: stored.media,
    };
  }

  private labelLimit(printer: PrinterRow): number {
    return (
      printer.maxLabelsPerJob ?? this.settings.get().defaultMaxLabelsPerJob ?? this.config.maxLabelsPerJob
    );
  }

  /**
   * Checks a print request without creating anything (used by POST /print/batch to validate every item before the
   * first job exists): document, data, printer/target and permissions. Throws the same AppErrors as create().
   */
  precheck(body: PrintBody, principal: Principal): void {
    if (body.priority !== undefined && !principal.perms.has("jobs:manage"))
      throw forbidden("Priorität erfordert jobs:manage");
    this.kioskCheck(principal, body);
    const { doc } = this.resolveDocument(body);
    const records = body.records ?? [body.data ?? {}];
    if (records.length < 1) throw new AppError(400, "validation_failed", "records leer");
    this.validate(doc, records);
    if (body.printer && body.target)
      throw new AppError(400, "validation_failed", "printer und target schließen sich aus");
    const printer = body.target ? this.route(principal, body.target).printer : this.resolvePrinter(principal, body.printer);
    this.kioskCheck(principal, body, printer.id);
  }

  /**
   * D-172 (spec 12: kiosk users only on released printers/templates): a kiosk user prints only stored templates from
   * `kioskTemplateIds` (empty: the quick formats) on printers from `kioskPrinterIds`, never inline documents or targets.
   */
  kioskCheck(principal: Principal, body: { template?: string; document?: unknown; target?: string }, printerId?: string) {
    if (principal.kind !== "user" || principal.user.role !== "kiosk") return;
    const s = this.settings.get();
    if (body.document !== undefined || !body.template) throw forbidden("Im Kiosk nur freigegebene Vorlagen");
    if (body.target) throw forbidden("Im Kiosk keine Ziele");
    const id = this.templates.resolveRef(body.template).template.id;
    const allowed = s.kioskTemplateIds.length ? s.kioskTemplateIds.includes(id) : id.startsWith("qf-");
    if (!allowed) throw forbidden("Diese Vorlage ist für den Kiosk nicht freigegeben");
    if (printerId !== undefined && !s.kioskPrinterIds.includes(printerId)) throw forbidden("Dieser Drucker ist für den Kiosk nicht freigegeben");
  }

  /** POST /print. Returns { job, created } (created=false for an idempotent replay). */
  create(
    body: PrintBody,
    principal: Principal,
    opts: { idempotencyKey?: string; batch?: { id: string; index: number }; source?: JobRow["source"] } = {},
  ): { job: JobRow; created: boolean } {
    const scope = principalScope(principal);
    const { dryRun: _d, ...fpBody } = body;
    const fingerprint = sha256(canonicalJson(fpBody));
    if (opts.idempotencyKey) {
      if (opts.idempotencyKey.length > 200)
        throw new AppError(400, "validation_failed", "Idempotency-Key zu lang (max. 200)");
      const existing = this.db
        .select()
        .from(schema.jobs)
        .where(
          and(eq(schema.jobs.idempotencyScope, scope), eq(schema.jobs.idempotencyKey, opts.idempotencyKey)),
        )
        .get();
      if (existing) {
        if (existing.requestFingerprint !== fingerprint)
          throw new AppError(
            409,
            "idempotency_conflict",
            "Idempotency-Key wurde mit anderem Inhalt verwendet",
          );
        return { job: existing, created: false };
      }
    }
    if (body.priority !== undefined && !principal.perms.has("jobs:manage"))
      throw forbidden("Priorität erfordert jobs:manage");

    this.kioskCheck(principal, body);
    const { doc, templateId, templateVersion, name } = this.resolveDocument(body);
    const records = body.records ?? [body.data ?? {}];
    if (records.length < 1) throw new AppError(400, "validation_failed", "records leer");
    this.validate(doc, records);
    if (body.printer && body.target)
      throw new AppError(400, "validation_failed", "printer und target schließen sich aus");
    const routed = body.target ? this.route(principal, body.target) : null;
    const printer = routed ? routed.printer : this.resolvePrinter(principal, body.printer);
    this.kioskCheck(principal, body, printer.id);
    const copies = body.copies ?? 1;
    const units = records.length * copies;
    const labelCount = units * doc.pages.length;
    const source: JobRow["source"] = opts.source ?? (principal.kind === "api_key" ? "api" : (body.source ?? "studio"));
    const policy = body.policy ?? printer.mismatchPolicy;
    const now = nowIso();
    const userName = principal.kind === "user" ? principal.user.displayName : principal.name;
    const title = (body.title ?? defaultTitle(doc, records[0]!, name)).slice(0, 200);

    // hold checks (spec 5.3)
    let hold: { reason: string; details: Record<string, unknown> } | null = routed?.hold ?? null;
    const limit = this.labelLimit(printer);
    if (hold) {
      /* no printer of the target fits (spec 5.4) */
    } else if (!printer.enabled) hold = { reason: "printer_disabled", details: { printerId: printer.id } };
    else if (labelCount > limit) hold = { reason: "label_limit", details: { labelCount, limit } };

    const id = newId("job");
    const refs = counterRefs(doc);
    const job = this.db.transaction((tx) => {
      const counters = this.counters.allocate(tx, refs, units);
      const built = this.buildContext(doc, printer, policy, { userName, now, counters });
      if (!hold && "mismatch" in built) hold = { reason: "media_mismatch", details: built.mismatch };
      tx.insert(schema.jobs)
        .values({
          id,
          createdAt: now,
          source,
          title,
          userId: principal.kind === "user" ? principal.id : null,
          apiKeyId: principal.kind === "api_key" ? principal.id : null,
          printerId: printer.id,
          targetId: routed?.target.id ?? null,
          templateId,
          templateVersion,
          document: templateId ? null : (doc as unknown as Record<string, unknown>),
          records,
          copies,
          labelCount,
          kind: "document",
          renderContext: ("ctx" in built
            ? built.ctx
            : { userName, now, counters, pending: true }) as unknown as Record<string, unknown>,
          state: hold ? "held" : "queued",
          holdReason: hold?.reason ?? null,
          holdDetails: hold?.details ?? null,
          policyOverride: body.policy ?? null,
          diagnostics: [],
          idempotencyScope: opts.idempotencyKey ? scope : null,
          idempotencyKey: opts.idempotencyKey ?? null,
          requestFingerprint: opts.idempotencyKey ? fingerprint : null,
          priority: body.priority ?? 0,
          batchId: opts.batch?.id ?? null,
          batchIndex: opts.batch?.index ?? null,
          // confirmWarnings: studio default true, API default false (spec 6.3) – kept in raster_options to avoid a column
          // confirmPrint: API key option "confirm AI prints" (spec 11.1) → held for confirmation after rendering
          rasterOptions: {
            confirmWarnings: body.confirmWarnings ?? principal.kind === "user",
            ...(principal.kind === "api_key" && principal.confirmPrints ? { confirmPrint: true } : {}),
          },
        })
        .run();
      return tx.select().from(schema.jobs).where(eq(schema.jobs.id, id)).get()!;
    });
    this.emit("job.created", id);
    if (job.state === "queued") void this.render(id);
    return { job, created: true };
  }

  /**
   * POST /print/raw (spec 6.3, scope `print:raw`): ZPL sent unchanged (spec 8 "Raw-Jobs"). No rendering, the job is
   * ready at once; the label count is estimated from the number of `^XA` formats × copies (D-159).
   */
  createRaw(
    body: { printer?: string; target?: string; zpl: string; copies?: number; title?: string },
    principal: Principal,
    opts: { idempotencyKey?: string } = {},
  ): { job: JobRow; created: boolean } {
    const scope = principalScope(principal);
    const fingerprint = sha256(canonicalJson({ raw: body }));
    if (opts.idempotencyKey) {
      if (opts.idempotencyKey.length > 200) throw new AppError(400, "validation_failed", "Idempotency-Key zu lang (max. 200)");
      const existing = this.db
        .select()
        .from(schema.jobs)
        .where(and(eq(schema.jobs.idempotencyScope, scope), eq(schema.jobs.idempotencyKey, opts.idempotencyKey)))
        .get();
      if (existing) {
        if (existing.requestFingerprint !== fingerprint)
          throw new AppError(409, "idempotency_conflict", "Idempotency-Key wurde mit anderem Inhalt verwendet");
        return { job: existing, created: false };
      }
    }
    if (body.printer && body.target) throw new AppError(400, "validation_failed", "printer und target schließen sich aus");
    const routed = body.target ? this.route(principal, body.target) : null;
    const printer = routed ? routed.printer : this.resolvePrinter(principal, body.printer);
    if (!supportsRaw(printer.driver))
      throw new AppError(422, "raw_unsupported", `Drucker "${printer.name}" (${printer.driver}) nimmt kein Raw-ZPL an`);
    if (!/\^XA/i.test(body.zpl)) throw new AppError(422, "zpl_invalid", "Kein ZPL-Format (^XA … ^XZ) gefunden");
    const copies = body.copies ?? 1;
    const formats = Math.max(1, (body.zpl.match(/\^XA/gi) ?? []).length);
    const labelCount = formats * copies;
    const limit = this.labelLimit(printer);
    const hold = routed?.hold
      ? routed.hold
      : !printer.enabled
        ? { reason: "printer_disabled", details: { printerId: printer.id } }
        : labelCount > limit
          ? { reason: "label_limit", details: { labelCount, limit } }
          : principal.kind === "api_key" && principal.confirmPrints
            ? { reason: "needs_confirmation", details: { confirmPrint: true } }
            : null;
    const id = newId("job");
    const now = nowIso();
    const userName = principal.kind === "user" ? principal.user.displayName : principal.name;
    const roll = printer.loadedRollId ? this.media.roll(printer.loadedRollId) : undefined;
    const prof = roll ? this.media.profile(roll.profileId) : undefined;
    this.db
      .insert(schema.jobs)
      .values({
        id,
        createdAt: now,
        source: principal.kind === "api_key" ? "api" : "studio",
        title: (body.title ?? `ZPL (${formats} Format${formats === 1 ? "" : "e"})`).slice(0, 200),
        userId: principal.kind === "user" ? principal.id : null,
        apiKeyId: principal.kind === "api_key" ? principal.id : null,
        printerId: printer.id,
        targetId: routed?.target.id ?? null,
        records: [{}],
        copies,
        labelCount,
        kind: "raw",
        sourceBlob: this.blobs.put(Buffer.from(body.zpl, "utf8")),
        sourceMime: "application/vnd.zebra-zpl",
        renderContext: {
          userName,
          now,
          dpi: this.printers.capabilities(printer).dpi,
          mediaHint: { sensing: prof?.sensing ?? "gap", widthMm: prof?.widthMm ?? 50, lengthMm: prof?.lengthMm ?? null },
        },
        state: hold ? "held" : "ready",
        holdReason: hold?.reason ?? null,
        holdDetails: hold?.details ?? null,
        diagnostics: [],
        idempotencyScope: opts.idempotencyKey ? scope : null,
        idempotencyKey: opts.idempotencyKey ?? null,
        requestFingerprint: opts.idempotencyKey ? fingerprint : null,
        priority: 0,
      })
      .run();
    this.emit("job.created", id);
    if (!hold) this.onReady();
    return { job: this.get(id)!, created: true };
  }

  /** Raster job from a foreign document (IPP Print-Job, spec 9.5). The label count is known after rastering. */
  createRaster(input: RasterJobInput): JobRow {
    const { printer } = input;
    const now = nowIso();
    const id = newId("job");
    const hold = !printer.enabled ? { reason: "printer_disabled", details: { printerId: printer.id } } : null;
    this.db
      .insert(schema.jobs)
      .values({
        id,
        createdAt: now,
        source: input.source,
        title: input.title.slice(0, 200),
        userId: input.userId,
        apiKeyId: input.apiKeyId,
        printerId: printer.id,
        records: [{}],
        copies: input.copies,
        labelCount: input.copies,
        kind: "raster",
        sourceBlob: input.blob,
        sourceMime: input.mime,
        renderContext: this.buildRasterContext(printer, input.options, {
          userName: input.userName,
          now,
        }) as unknown as Record<string, unknown>,
        state: hold ? "held" : "queued",
        holdReason: hold?.reason ?? null,
        holdDetails: hold?.details ?? null,
        diagnostics: [],
        rasterOptions: input.options as unknown as Record<string, unknown>,
      })
      .run();
    this.emit("job.created", id);
    if (!hold) void this.render(id);
    return this.get(id)!;
  }

  /** Target of a raster job: the loaded roll, else the client's media, else head width × default length. */
  private buildRasterContext(
    printer: PrinterRow,
    opts: RasterJobOptions,
    base: { userName: string; now: string },
  ): StoredRenderContext {
    const caps = this.printers.capabilities(printer);
    const roll = printer.loadedRollId ? this.media.roll(printer.loadedRollId) : undefined;
    const prof = roll ? this.media.profile(roll.profileId) : undefined;
    const s = this.settings.get();
    const headMm = Math.round(((caps.printWidthDots * 25.4) / caps.dpi) * 10) / 10;
    const widthMm = prof?.widthMm ?? opts.mediaMm?.widthMm ?? headMm;
    const lengthMm = prof ? (prof.lengthMm ?? printer.continuousDefaultLengthMm) : (opts.mediaMm?.lengthMm ?? printer.continuousDefaultLengthMm);
    return {
      size: {
        layoutWidthMm: widthMm,
        layoutHeightMm: lengthMm,
        rotation: 0,
        scale: 1,
        offsetMm: { x: 0, y: 0 },
        outputWidthMm: widthMm,
        outputHeightMm: lengthMm,
      },
      dpi: caps.dpi,
      locale: s.locale,
      timeZone: s.timeZone,
      calibration: { offsetXMm: printer.calibrationOffsetXMm, offsetYMm: printer.calibrationOffsetYMm },
      outputRotation: (printer.outputRotation as 0 | 90 | 180 | 270) ?? 0,
      media: { widthMm, lengthMm: prof ? prof.lengthMm : lengthMm, printWidthDots: caps.printWidthDots, alignment: caps.mediaAlignment },
      mediaHint: { sensing: prof?.sensing ?? "gap", widthMm, lengthMm: prof ? prof.lengthMm : lengthMm },
      mediaProfileId: prof?.id ?? null,
      mediaName: prof?.name ?? "",
      printerName: printer.name,
      userName: base.userName,
      now: base.now,
      counters: [],
      pages: 1,
      labelLengthMm: lengthMm,
    };
  }

  /** queued → rendering → ready | held (media_mismatch, label_limit, needs_confirmation) | failed */
  private async renderRaster(j0: JobRow): Promise<void> {
    const id = j0.id;
    const stored = j0.renderContext as unknown as StoredRenderContext;
    const opts = j0.rasterOptions as unknown as RasterJobOptions;
    const res = await this.pool.rasterize({
      kind: "rasterize",
      path: this.blobs.pathOf(j0.sourceBlob!),
      mime: j0.sourceMime,
      target: { widthMm: stored.size.outputWidthMm, heightMm: stored.size.outputHeightMm, dpi: stored.dpi },
      opts: { policy: opts.policy, dither: opts.dither, rotate: opts.rotate },
      pageRanges: opts.pageRanges,
      transform: {
        dpi: stored.dpi,
        calibration: stored.calibration,
        outputRotation: stored.outputRotation,
        media: stored.media,
      },
      maxPages: MAX_RASTER_PAGES,
    });
    const cur = this.get(id)!;
    if (cur.state !== "rendering") return; // canceled meanwhile
    const printer = this.printers.require(cur.printerId);
    if (res.mismatch) {
      this.setState(this.db, id, "held", {
        holdReason: "media_mismatch",
        holdDetails: {
          ...res.mismatch,
          labelWidthMm: stored.size.outputWidthMm,
          labelHeightMm: stored.size.outputHeightMm,
          mediaProfileId: stored.mediaProfileId,
          mediaName: stored.mediaName,
        },
      });
      this.emit("job.updated", id);
      return;
    }
    const manifest: ArtifactManifest = { engineVersion: ENGINE_VERSION, dpi: stored.dpi, labels: [], diagnostics: res.diagnostics };
    const blobs = res.pages.map((pg) => this.blobs.put(pg.png));
    let index = 0;
    for (let c = 0; c < cur.copies; c++)
      res.pages.forEach((pg, i) =>
        manifest.labels.push({
          index: index++,
          recordIndex: 0,
          copyIndex: c,
          pageId: `page-${i + 1}`,
          blob: blobs[i]!,
          widthDots: pg.widthDots,
          heightDots: pg.heightDots,
        }),
      );
    // label count = copies × all pages of the document, also those beyond the raster cap (spec 9.5)
    const labelCount = cur.copies * res.totalPages;
    const limit =
      cur.source === "ipp" ? Math.min(this.labelLimit(printer), this.settings.get().ippMaxLabelsPerJob) : this.labelLimit(printer);
    const errors = res.diagnostics.filter((d) => d.severity === "error");
    const warnings = res.diagnostics.filter((d) => d.severity === "warning");
    const hold =
      labelCount > limit
        ? { reason: "label_limit", details: { labelCount, limit } }
        : errors.length || (!opts.confirmWarnings && warnings.length)
          ? { reason: "needs_confirmation", details: { diagnostics: [...errors, ...warnings].map((d) => d.code) } }
          : null;
    this.setState(this.db, id, hold ? "held" : "ready", {
      labelCount: manifest.labels.length,
      artifactManifest: this.blobs.put(Buffer.from(JSON.stringify(manifest))),
      diagnostics: res.diagnostics,
      holdReason: hold?.reason ?? null,
      holdDetails: hold?.details ?? null,
    });
    this.emit("job.updated", id);
    if (!hold) this.onReady();
  }

  // -------------------------------------------------------------------------------------------
  // Rendering

  private documentOf(j: JobRow): LabelDocument {
    if (j.document) return j.document as unknown as LabelDocument;
    const v = this.templates.version(j.templateId!, j.templateVersion!);
    if (!v) throw new Error("template version missing");
    return v.document;
  }

  /** queued → rendering → ready | held(needs_confirmation) | failed(render_error) */
  async render(id: string): Promise<void> {
    if (this.rendering.has(id)) return;
    const j0 = this.get(id);
    if (!j0 || j0.state !== "queued") return;
    this.rendering.add(id);
    try {
      this.setState(this.db, id, "rendering");
      this.emit("job.updated", id);
      if (j0.kind === "raster") return await this.renderRaster(j0);
      const doc = this.documentOf(j0);
      const stored = j0.renderContext as unknown as StoredRenderContext;
      const records = j0.records;
      const labels = [];
      let index = 0;
      for (let r = 0; r < records.length; r++) {
        for (let c = 0; c < j0.copies; c++) {
          const unit = r * j0.copies + c;
          const ctx = this.renderContextFor(stored, id, unit, r, c, records.length, j0.copies, records[r]!);
          for (let p = 0; p < doc.pages.length; p++)
            labels.push({ index: index++, recordIndex: r, copyIndex: c, data: records[r]!, ctx });
        }
      }
      const res = await this.pool.render({
        kind: "mono",
        doc,
        labels,
        fonts: this.assets.fonts(),
        components: this.templates.componentsFor(doc),
      });
      const manifest: ArtifactManifest = {
        engineVersion: res.engineVersion,
        dpi: stored.dpi,
        labels: [],
        diagnostics: res.diagnostics,
      };
      for (const l of res.labels.sort((a, b) => a.index - b.index)) {
        const blob = this.blobs.put(l.png);
        manifest.labels.push({
          index: l.index,
          recordIndex: l.recordIndex,
          copyIndex: l.copyIndex,
          pageId: l.pageId,
          blob,
          widthDots: l.widthDots,
          heightDots: l.heightDots,
        });
      }
      const manifestBlob = this.blobs.put(Buffer.from(JSON.stringify(manifest)));
      const cur = this.get(id)!;
      if (cur.state !== "rendering") return; // canceled meanwhile
      const errors = res.diagnostics.filter((d) => d.severity === "error");
      const warnings = res.diagnostics.filter((d) => d.severity === "warning");
      const ro = (cur.rasterOptions as { confirmWarnings?: boolean; confirmPrint?: boolean } | null) ?? {};
      const confirmWarnings = ro.confirmWarnings ?? true;
      const needsConfirm = errors.length > 0 || (!confirmWarnings && warnings.length > 0) || ro.confirmPrint === true;
      this.setState(this.db, id, needsConfirm ? "held" : "ready", {
        artifactManifest: manifestBlob,
        diagnostics: res.diagnostics,
        holdReason: needsConfirm ? "needs_confirmation" : null,
        holdDetails: needsConfirm
          ? { diagnostics: [...errors, ...warnings].map((d) => d.code), ...(ro.confirmPrint ? { confirmPrint: true } : {}) }
          : null,
      });
      this.emit("job.updated", id);
      if (!needsConfirm) this.onReady();
    } catch (e) {
      // worker errors arrive as "<name>: <message>" followed by the stack
      const text = String((e as Error).message ?? e);
      const unsupported = /^UnsupportedDocument: /.exec(text);
      this.setState(this.db, id, "failed", {
        errorCode: unsupported ? "document_format_not_supported" : "render_error",
        errorMessage: (unsupported ? text.slice(unsupported[0].length).split(NL)[0]! : text).slice(0, 500),
        finishedAt: nowIso(),
      });
      this.emit("job.updated", id);
    } finally {
      this.rendering.delete(id);
    }
  }

  /** Synchronous preview/render for POST /render (no job). */
  async renderOnly(body: RenderBody, principal: Principal) {
    this.kioskCheck(principal, body);
    const { doc } = this.resolveDocument(body);
    const records = body.records ?? [body.data ?? {}];
    this.validate(doc, records);
    const now = nowIso();
    const userName = principal.kind === "user" ? principal.user.displayName : principal.name;
    let stored: StoredRenderContext;
    if (body.printer) {
      const printer = this.resolvePrinter(principal, body.printer);
      const built = this.buildContext(doc, printer, body.policy ?? printer.mismatchPolicy, {
        userName,
        now,
        counters: [],
      });
      if ("mismatch" in built)
        throw new AppError(409, "media_mismatch", "Etikettengröße passt nicht zum eingelegten Medium", {
          errors: [{ path: "printer", code: "media_mismatch", message: JSON.stringify(built.mismatch) }],
        });
      stored = built.ctx;
    } else {
      const s = this.settings.get();
      const d = designSize(doc);
      const size = previewSize(doc);
      stored = {
        size,
        dpi: body.dpi ?? 300,
        locale: s.locale,
        timeZone: s.timeZone,
        calibration: { offsetXMm: 0, offsetYMm: 0 },
        outputRotation: 0,
        media: {
          widthMm: d.widthMm,
          lengthMm: d.heightMm,
          printWidthDots: Math.ceil((d.widthMm * (body.dpi ?? 300)) / 25.4) + 8,
        },
        mediaHint: { sensing: "gap", widthMm: d.widthMm, lengthMm: d.heightMm },
        mediaProfileId: null,
        mediaName: "",
        printerName: "",
        userName,
        now,
        counters: [],
        pages: doc.pages.length,
        labelLengthMm: size.outputHeightMm,
      };
    }
    // counters are previewed (not reserved): next value of each counter
    const preview: Record<string, string> = {};
    for (const name of counterRefs(doc)) {
      const c = this.counters.get(name);
      preview[name] = c ? `${c.prefix}${String(c.value + c.step).padStart(c.pad, "0")}` : "1";
    }
    stored.counters = [preview];
    const copies = body.copies ?? 1;
    const labels = [];
    let index = 0;
    for (let r = 0; r < records.length; r++)
      for (let c = 0; c < copies; c++) {
        const ctx = this.renderContextFor(
          stored,
          "preview0000",
          0,
          r,
          c,
          records.length,
          copies,
          records[r]!,
        );
        for (let p = 0; p < doc.pages.length; p++)
          labels.push({ index: index++, recordIndex: r, copyIndex: c, data: records[r]!, ctx });
      }
    const res = await this.pool.render({
      kind: "mono",
      doc,
      labels: labels.slice(0, 200),
      fonts: this.assets.fonts(),
      components: this.templates.componentsFor(doc),
    });
    return {
      labels: res.labels.sort((a, b) => a.index - b.index),
      diagnostics: res.diagnostics,
      resolvedSize: stored.size,
      dpi: stored.dpi,
      engineVersion: res.engineVersion,
    };
  }

  // -------------------------------------------------------------------------------------------
  // User transitions

  release(p: Principal, id: string, policy?: "fit" | "fill" | "ignore") {
    const j = this.requireVisible(p, id);
    if (j.state !== "held") throw conflict("invalid_state", `Job ist nicht angehalten (${j.state})`);
    if (j.holdReason === "printer_disabled") {
      const pr = this.printers.get(j.printerId);
      if (!pr?.enabled) throw conflict("printer_disabled", "Drucker ist deaktiviert");
    }
    if (j.holdReason === "no_printer_for_target" && j.targetId && this.targets) {
      const r = this.targets.route(j.targetId);
      if (r.hold) throw conflict("no_printer_for_target", "Weiterhin kein passender Drucker für das Ziel");
      this.db.update(schema.jobs).set({ printerId: r.printer.id }).where(eq(schema.jobs.id, id)).run();
      j.printerId = r.printer.id;
    }
    if (j.kind === "raw") {
      this.setState(this.db, id, "ready", { holdReason: null, holdDetails: null });
      this.emit("job.updated", id);
      this.onReady();
      return this.get(id)!;
    }
    if (j.artifactManifest && j.holdReason !== "media_mismatch") {
      this.setState(this.db, id, "ready", { holdReason: null, holdDetails: null });
      this.emit("job.updated", id);
      this.onReady();
      return this.get(id)!;
    }
    const printer = this.printers.require(j.printerId);
    if (j.kind === "raster") {
      const prevOpts = j.rasterOptions as unknown as RasterJobOptions;
      const opts: RasterJobOptions = { ...prevOpts, policy: policy ?? (prevOpts.policy === "hold" ? "fit" : prevOpts.policy) };
      const prevCtx = j.renderContext as unknown as StoredRenderContext;
      this.setState(this.db, id, "queued", {
        holdReason: null,
        holdDetails: null,
        policyOverride: policy ?? j.policyOverride,
        rasterOptions: opts as unknown as Record<string, unknown>,
        renderContext: this.buildRasterContext(printer, opts, { userName: prevCtx.userName, now: prevCtx.now }) as unknown as Record<string, unknown>,
        artifactManifest: null,
      });
      this.emit("job.updated", id);
      void this.render(id);
      return this.get(id)!;
    }
    const doc = this.documentOf(j);
    const prev = j.renderContext as unknown as Partial<StoredRenderContext>;
    const usePolicy =
      policy ?? (j.policyOverride as "hold" | "fit" | "fill" | "ignore" | null) ?? printer.mismatchPolicy;
    const built = this.buildContext(doc, printer, usePolicy, {
      userName: prev.userName ?? "",
      now: prev.now ?? j.createdAt,
      counters: prev.counters ?? [],
    });
    if ("mismatch" in built) {
      this.setState(this.db, id, "held", { holdReason: "media_mismatch", holdDetails: built.mismatch });
      this.emit("job.updated", id);
      throw new AppError(
        409,
        "media_mismatch",
        "Etikettengröße passt weiterhin nicht – Richtlinie fit/fill/ignore wählen",
      );
    }
    this.setState(this.db, id, "queued", {
      holdReason: null,
      holdDetails: null,
      policyOverride: policy ?? j.policyOverride,
      renderContext: built.ctx as unknown as Record<string, unknown>,
      artifactManifest: null,
    });
    this.emit("job.updated", id);
    void this.render(id);
    return this.get(id)!;
  }

  cancel(p: Principal, id: string) {
    const j = this.requireVisible(p, id);
    if (["held", "queued", "rendering", "ready"].includes(j.state)) {
      this.setState(this.db, id, "canceled", { finishedAt: nowIso() });
      this.emit("job.updated", id);
      if (j.batchId) this.onReady(); // later jobs of its label set may go now (D-169)
      return this.get(id)!;
    }
    if (j.state === "dispatched") {
      const a = this.attempts(id).at(-1);
      if (a && this.sendCancel(a.nodeId, id, a.id)) return this.get(id)!;
      // node unreachable: offer can never start
      this.setState(this.db, id, "canceled", { finishedAt: nowIso() });
      if (a)
        this.db
          .update(schema.jobAttempts)
          .set({ state: "canceled", finishedAt: nowIso() })
          .where(eq(schema.jobAttempts.id, a.id))
          .run();
      this.emit("job.updated", id);
      return this.get(id)!;
    }
    throw conflict("invalid_state", `Job im Zustand "${j.state}" kann nicht abgebrochen werden`);
  }

  retry(p: Principal, id: string) {
    const j = this.requireVisible(p, id);
    if (j.state !== "failed")
      throw conflict("invalid_state", "Nur fehlgeschlagene Jobs können wiederholt werden");
    if (j.artifactManifest) {
      this.setState(this.db, id, "ready", { errorCode: null, errorMessage: null, finishedAt: null });
      this.emit("job.updated", id);
      this.onReady();
    } else {
      this.setState(this.db, id, "queued", { errorCode: null, errorMessage: null, finishedAt: null });
      this.emit("job.updated", id);
      void this.render(id);
    }
    return this.get(id)!;
  }

  /** New job from the same artifact (JOB-05, QP-09); optionally only labels from `fromLabel`. */
  reprint(p: Principal, id: string, opts: { fromLabel?: number; printer?: string; batch?: { id: string; index: number } }) {
    if (!p.perms.has("print")) throw forbidden();
    const j = this.requireVisible(p, id);
    if (!["completed", "unknown", "failed", "canceled"].includes(j.state))
      throw conflict("invalid_state", "Job ist noch aktiv");
    const m = this.manifest(j);
    if (!m) throw conflict("artifact_expired", "Artefakt nicht mehr vorhanden – Nachdruck nicht möglich");
    const printer = opts.printer ? this.resolvePrinter(p, opts.printer) : this.printers.require(j.printerId);
    const caps = this.printers.capabilities(printer);
    if (caps.dpi !== m.dpi)
      throw conflict("dpi_mismatch", `Artefakt hat ${m.dpi} dpi, Drucker ${caps.dpi} dpi`);
    const from = opts.fromLabel ?? 0;
    const labels = m.labels.filter((l) => l.index >= from).map((l, i) => ({ ...l, index: i }));
    if (!labels.length)
      throw new AppError(400, "validation_failed", "fromLabel liegt hinter dem letzten Etikett");
    const newManifest: ArtifactManifest = { ...m, labels };
    const manifestBlob = this.blobs.put(Buffer.from(JSON.stringify(newManifest)));
    const nid = newId("job");
    const hold = !printer.enabled
      ? { reason: "printer_disabled", details: { printerId: printer.id } }
      : labels.length > this.labelLimit(printer)
        ? { reason: "label_limit", details: { labelCount: labels.length, limit: this.labelLimit(printer) } }
        : null;
    this.db
      .insert(schema.jobs)
      .values({
        id: nid,
        createdAt: nowIso(),
        source: "reprint",
        title: j.title,
        userId: p.kind === "user" ? p.id : null,
        apiKeyId: p.kind === "api_key" ? p.id : null,
        printerId: printer.id,
        templateId: j.templateId,
        templateVersion: j.templateVersion,
        document: j.document,
        records: j.records,
        copies: j.copies,
        labelCount: labels.length,
        kind: j.kind,
        sourceBlob: j.sourceBlob,
        sourceMime: j.sourceMime,
        renderContext: j.renderContext,
        state: hold ? "held" : "ready",
        holdReason: hold?.reason ?? null,
        holdDetails: hold?.details ?? null,
        artifactManifest: manifestBlob,
        diagnostics: j.diagnostics,
        reprintOf: j.id,
        rasterOptions: j.rasterOptions,
        batchId: opts.batch?.id ?? null,
        batchIndex: opts.batch?.index ?? null,
      })
      .run();
    this.emit("job.created", nid);
    if (!hold) this.onReady();
    return this.get(nid)!;
  }

  // -------------------------------------------------------------------------------------------
  // Dispatching (called by the dispatcher)

  nextReady(printerId: string): JobRow | undefined {
    const candidates = this.db
      .select()
      .from(schema.jobs)
      .where(and(eq(schema.jobs.printerId, printerId), eq(schema.jobs.state, "ready")))
      .orderBy(desc(schema.jobs.priority), asc(schema.jobs.createdAt), asc(schema.jobs.batchIndex), asc(schema.jobs.id))
      .limit(50)
      .all();
    // D-169: a job of a label set waits until the earlier jobs of the same set on this printer are out of the queue
    // (rendering finishes in any order; held ones block, so the set comes out in the order it was sent)
    return candidates.find((j) => {
      if (!j.batchId || j.batchIndex === null) return true;
      const earlier = this.db
        .select({ id: schema.jobs.id })
        .from(schema.jobs)
        .where(
          and(
            eq(schema.jobs.batchId, j.batchId),
            eq(schema.jobs.printerId, printerId),
            lt(schema.jobs.batchIndex, j.batchIndex),
            inArray(schema.jobs.state, ["held", "queued", "rendering", "ready"]),
          ),
        )
        .get();
      return !earlier;
    });
  }

  printersWithReadyJobs(): string[] {
    return this.db
      .selectDistinct({ id: schema.jobs.printerId })
      .from(schema.jobs)
      .where(eq(schema.jobs.state, "ready"))
      .all()
      .map((r) => r.id);
  }

  printerBusy(printerId: string): boolean {
    return !!this.db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.printerId, printerId), inArray(schema.jobs.state, ACTIVE)))
      .get();
  }

  /** Re-check holds before dispatch (roll may have changed). Returns false if the job was held. */
  recheckBeforeDispatch(j: JobRow, printer: PrinterRow): boolean {
    let hold: { reason: string; details: Record<string, unknown> } | null = null;
    if (!printer.enabled) hold = { reason: "printer_disabled", details: { printerId: printer.id } };
    else {
      const stored = j.renderContext as unknown as StoredRenderContext;
      const roll = printer.loadedRollId ? this.media.roll(printer.loadedRollId) : undefined;
      const currentProfile = roll?.profileId ?? null;
      if (stored.mediaProfileId && currentProfile !== stored.mediaProfileId) {
        hold = {
          reason: "media_mismatch",
          details: { renderedFor: stored.mediaProfileId, loaded: currentProfile, rerender: true },
        };
      }
    }
    if (!hold) return true;
    // media changed: the artifact is stale → re-render on release
    this.setState(this.db, j.id, "held", {
      holdReason: hold.reason,
      holdDetails: hold.details,
      ...(hold.reason === "media_mismatch" ? { artifactManifest: null } : {}),
    });
    this.emit("job.updated", j.id);
    return false;
  }

  /** ready → dispatched; returns the offer + page payloads. */
  dispatch(j: JobRow, printer: PrinterRow): Offer | null {
    if (j.kind === "raw") return this.dispatchRaw(j, printer);
    const m = this.manifest(j);
    if (!m) {
      this.setState(this.db, j.id, "queued", { artifactManifest: null });
      void this.render(j.id);
      return null;
    }
    const stored = j.renderContext as unknown as StoredRenderContext;
    const uniq = new Map<string, number>();
    const pages: Offer["pages"] = [];
    const offerPages: Payload<"job.offer">["pages"] = [];
    const sequence: number[] = [];
    for (const l of m.labels.slice(j.labelsDone)) {
      let idx = uniq.get(l.blob);
      if (idx === undefined) {
        idx = offerPages.length;
        uniq.set(l.blob, idx);
        const bmp = decodeMonoPng(this.blobs.getSync(l.blob), m.dpi);
        offerPages.push({ hash: l.blob, widthDots: bmp.widthDots, heightDots: bmp.heightDots });
        pages.push({ hash: l.blob, data: deflateRawSync(bmp.data) });
      }
      sequence.push(idx);
    }
    const attemptNo = this.attempts(j.id).length + 1;
    const attemptId = newId("att");
    const now = nowIso();
    this.db.transaction((tx) => {
      tx.insert(schema.jobAttempts)
        .values({
          id: attemptId,
          jobId: j.id,
          nodeId: printer.nodeId!,
          attemptNo,
          state: "offered",
          offeredAt: now,
        })
        .run();
      this.setState(tx, j.id, "dispatched", { dispatchedAt: now, mediaRollId: printer.loadedRollId });
    });
    this.emit("job.updated", j.id);
    const roll = printer.loadedRollId ? this.media.roll(printer.loadedRollId) : undefined;
    const prof = roll ? this.media.profile(roll.profileId) : undefined;
    const jobSettings: Record<string, unknown> = { ...(printer.jobSettings ?? {}) };
    if (prof && jobSettings.labelType === undefined) jobSettings.labelType = prof.sensing;
    return {
      nodeId: printer.nodeId!,
      attemptId,
      offer: {
        jobId: j.id,
        attemptId,
        printerId: printer.id,
        kind: "raster",
        dpi: m.dpi,
        pages: offerPages,
        sequence,
        mediaHint: stored.mediaHint,
        jobSettings,
      },
      pages,
    };
  }

  /** Raw job → one identity-encoded payload (the ZPL repeated `copies` times), offer kind `raw` (spec 7.3). */
  private dispatchRaw(j: JobRow, printer: PrinterRow): Offer | null {
    if (!j.sourceBlob || !this.blobs.has(j.sourceBlob)) {
      this.setState(this.db, j.id, "failed", { errorCode: "artifact_expired", errorMessage: "ZPL-Daten nicht mehr vorhanden", finishedAt: nowIso() });
      this.emit("job.updated", j.id);
      return null;
    }
    const zpl = this.blobs.getSync(j.sourceBlob);
    const data = Buffer.concat(Array.from({ length: j.copies }, () => zpl));
    const stored = j.renderContext as { dpi?: number; mediaHint?: StoredRenderContext["mediaHint"] };
    const attemptNo = this.attempts(j.id).length + 1;
    const attemptId = newId("att");
    const now = nowIso();
    this.db.transaction((tx) => {
      tx.insert(schema.jobAttempts).values({ id: attemptId, jobId: j.id, nodeId: printer.nodeId!, attemptNo, state: "offered", offeredAt: now }).run();
      this.setState(tx, j.id, "dispatched", { dispatchedAt: now, mediaRollId: printer.loadedRollId });
    });
    this.emit("job.updated", j.id);
    const hash = sha256(data);
    return {
      nodeId: printer.nodeId!,
      attemptId,
      offer: {
        jobId: j.id,
        attemptId,
        printerId: printer.id,
        kind: "raw",
        dpi: stored.dpi ?? this.printers.capabilities(printer).dpi,
        pages: [{ hash, widthDots: 0, heightDots: 0 }],
        sequence: [0],
        mediaHint: stored.mediaHint ?? { sensing: "gap", widthMm: 50, lengthMm: null },
        jobSettings: { ...(printer.jobSettings ?? {}) },
      },
      pages: [{ hash, data, encoding: "identity" }],
    };
  }

  // -------------------------------------------------------------------------------------------
  // Node results (idempotent via attemptId)

  private attempt(attemptId: string): AttemptRow | undefined {
    return this.db.select().from(schema.jobAttempts).where(eq(schema.jobAttempts.id, attemptId)).get();
  }
  private terminal(a: AttemptRow) {
    return a.state === "completed" || a.state === "failed" || a.state === "unknown" || a.state === "canceled";
  }

  /** dispatched → ready (not started): rejection, disconnect before job.started. */
  backToReady(attemptId: string, code: string, message: string) {
    const a = this.attempt(attemptId);
    if (!a || this.terminal(a) || a.state === "started") return;
    const j = this.get(a.jobId)!;
    this.db.transaction((tx) => {
      tx.update(schema.jobAttempts)
        .set({ state: "failed", errorCode: code, errorMessage: message, finishedAt: nowIso() })
        .where(eq(schema.jobAttempts.id, attemptId))
        .run();
      if (j.state === "dispatched") this.setState(tx, j.id, "ready");
    });
    this.emit("job.updated", j.id);
  }

  started(attemptId: string) {
    const a = this.attempt(attemptId);
    if (!a || this.terminal(a)) return;
    const now = nowIso();
    this.db.transaction((tx) => {
      if (a.state === "offered")
        tx.update(schema.jobAttempts)
          .set({ state: "started", startedAt: now })
          .where(eq(schema.jobAttempts.id, attemptId))
          .run();
      const j = tx.select().from(schema.jobs).where(eq(schema.jobs.id, a.jobId)).get()!;
      if (j.state === "dispatched" || j.state === "canceled")
        this.setState(tx, j.id, "printing", { startedAt: j.startedAt ?? now });
    });
    this.clearUnknownTimer(a.jobId);
    this.emit("job.updated", a.jobId);
  }

  /** Writes ledger rows for labels up to `labelsDone` of this attempt. */
  progress(attemptId: string, labelsDone: number, confirmation: "transport" | "device") {
    const a = this.attempt(attemptId);
    if (!a || this.terminal(a)) return;
    if (a.state === "offered") this.started(attemptId);
    const after = this.recordLabels(a, labelsDone, "printed", confirmation);
    after.forEach((f) => f());
    const j = this.get(a.jobId)!;
    this.bus.emit("job.progress", {
      id: j.id,
      labelsDone: j.labelsDone,
      labelCount: j.labelCount,
      userId: j.userId,
      apiKeyId: j.apiKeyId,
    });
  }

  private recordLabels(
    a: AttemptRow,
    upTo: number,
    outcome: "printed" | "unknown",
    confirmation: "transport" | "device" | "estimated",
  ): (() => void)[] {
    const after: (() => void)[] = [];
    this.db.transaction((tx) => {
      const cur = tx.select().from(schema.jobAttempts).where(eq(schema.jobAttempts.id, a.id)).get()!;
      const j = tx.select().from(schema.jobs).where(eq(schema.jobs.id, a.jobId)).get()!;
      const offset = j.labelsDone - cur.labelsDone;
      const target = Math.min(upTo, j.labelCount - offset);
      if (target <= cur.labelsDone) return;
      const stored = j.renderContext as unknown as StoredRenderContext;
      const roll = j.mediaRollId
        ? tx.select().from(schema.mediaRolls).where(eq(schema.mediaRolls.id, j.mediaRollId)).get()
        : undefined;
      const prof = roll
        ? tx.select().from(schema.mediaProfiles).where(eq(schema.mediaProfiles.id, roll.profileId)).get()
        : undefined;
      const endless = prof ? prof.lengthMm === null : false;
      const now = nowIso();
      for (let i = cur.labelsDone; i < target; i++) {
        tx.insert(schema.ledger)
          .values({
            jobId: j.id,
            labelIndex: offset + i,
            at: now,
            printerId: j.printerId,
            mediaRollId: roll?.id ?? null,
            mediaProfileId: prof?.id ?? null,
            templateId: j.templateId,
            templateVersion: j.templateVersion,
            source: j.source,
            userId: j.userId,
            apiKeyId: j.apiKeyId,
            outcome,
            confirmation,
            lengthMm: stored.labelLengthMm ?? null,
          })
          .onConflictDoNothing()
          .run();
        if (roll) {
          const f = this.media.consume(tx, roll.id, endless ? (stored.labelLengthMm ?? 0) : 1);
          if (f) after.push(f);
        }
      }
      const n = target - cur.labelsDone;
      if (outcome === "printed") {
        tx.update(schema.jobAttempts)
          .set({ labelsDone: target })
          .where(eq(schema.jobAttempts.id, a.id))
          .run();
        tx.update(schema.jobs)
          .set({ labelsDone: offset + target })
          .where(eq(schema.jobs.id, j.id))
          .run();
        if (j.templateId) this.templates.markPrinted(tx, j.templateId, n);
      }
    });
    return after;
  }

  completed(
    attemptId: string,
    p: { labelsDone: number; bytesSent: number; confirmation: "transport" | "device" },
  ) {
    const a = this.attempt(attemptId);
    if (!a || this.terminal(a)) return;
    if (a.state === "offered") this.started(attemptId);
    const j0 = this.get(a.jobId)!;
    const expected = j0.labelCount - (j0.labelsDone - a.labelsDone);
    // job.completed means "all labels" (spec 7.5); trust the larger of reported and expected
    const after = this.recordLabels(
      this.attempt(attemptId)!,
      Math.max(p.labelsDone, expected),
      "printed",
      p.confirmation,
    );
    const now = nowIso();
    this.db.transaction((tx) => {
      tx.update(schema.jobAttempts)
        .set({ state: "completed", bytesSent: p.bytesSent, confirmation: p.confirmation, finishedAt: now })
        .where(eq(schema.jobAttempts.id, attemptId))
        .run();
      this.setState(tx, a.jobId, "completed", { finishedAt: now });
    });
    this.clearUnknownTimer(a.jobId);
    after.forEach((f) => f());
    this.emit("job.updated", a.jobId);
    this.onReady();
  }

  failed(
    attemptId: string,
    p: { labelsDone: number; bytesSent: number; safe: boolean; code: string; message: string },
  ) {
    const a = this.attempt(attemptId);
    if (!a || this.terminal(a)) return;
    const after = this.recordLabels(a, p.labelsDone, "printed", "transport");
    const now = nowIso();
    if (p.safe) {
      this.db.transaction((tx) => {
        tx.update(schema.jobAttempts)
          .set({
            state: "failed",
            bytesSent: p.bytesSent,
            errorCode: p.code,
            errorMessage: p.message,
            finishedAt: now,
          })
          .where(eq(schema.jobAttempts.id, attemptId))
          .run();
        this.setState(tx, a.jobId, "failed", { errorCode: p.code, errorMessage: p.message, finishedAt: now });
      });
    } else {
      after.push(...this.markUnknown(attemptId, p.code, p.message, p.bytesSent));
    }
    this.clearUnknownTimer(a.jobId);
    after.forEach((f) => f());
    this.emit("job.updated", a.jobId);
    this.onReady();
  }

  /** Outcome unclear: remaining labels → ledger `unknown` (spec 5.5). */
  private markUnknown(attemptId: string, code: string, message: string, bytesSent?: number): (() => void)[] {
    const a = this.attempt(attemptId)!;
    const j = this.get(a.jobId)!;
    const expected = j.labelCount - (j.labelsDone - a.labelsDone);
    const after = this.recordLabels(a, expected, "unknown", "estimated");
    const now = nowIso();
    this.db.transaction((tx) => {
      tx.update(schema.jobAttempts)
        .set({
          state: "unknown",
          errorCode: code,
          errorMessage: message,
          finishedAt: now,
          ...(bytesSent !== undefined ? { bytesSent } : {}),
        })
        .where(eq(schema.jobAttempts.id, attemptId))
        .run();
      this.setState(tx, a.jobId, "unknown", { errorCode: code, errorMessage: message, finishedAt: now });
    });
    return after;
  }

  unknown(attemptId: string, p: { labelsDone: number; code?: string; message?: string }) {
    const a = this.attempt(attemptId);
    if (!a || this.terminal(a)) return;
    const after = this.recordLabels(a, p.labelsDone, "printed", "transport");
    after.push(...this.markUnknown(attemptId, p.code ?? "outcome_unknown", p.message ?? "Ausgang unklar"));
    this.clearUnknownTimer(a.jobId);
    after.forEach((f) => f());
    this.emit("job.updated", a.jobId);
    this.onReady();
  }

  canceledByNode(attemptId: string) {
    const a = this.attempt(attemptId);
    if (!a || this.terminal(a)) return;
    const now = nowIso();
    this.db.transaction((tx) => {
      tx.update(schema.jobAttempts)
        .set({ state: "canceled", finishedAt: now })
        .where(eq(schema.jobAttempts.id, attemptId))
        .run();
      this.setState(tx, a.jobId, "canceled", { finishedAt: now });
    });
    this.emit("job.updated", a.jobId);
    this.onReady();
  }

  /** Active (non-terminal) attempts of a node. */
  activeAttempts(nodeId: string): AttemptRow[] {
    return this.db
      .select()
      .from(schema.jobAttempts)
      .where(
        and(eq(schema.jobAttempts.nodeId, nodeId), inArray(schema.jobAttempts.state, ["offered", "started"])),
      )
      .all();
  }

  /** Node connection lost: not-started offers go back to `ready`; printing jobs get the 120 s grace period. */
  nodeLost(nodeId: string) {
    for (const a of this.activeAttempts(nodeId)) {
      if (a.state === "offered")
        this.backToReady(a.id, "node_disconnected", "Node-Verbindung verloren vor Start");
      else this.armUnknownTimer(a);
    }
    this.onReady();
  }

  armUnknownTimer(a: AttemptRow) {
    if (this.unknownTimers.has(a.jobId)) return;
    const t = setTimeout(() => {
      this.unknownTimers.delete(a.jobId);
      const cur = this.attempt(a.id);
      if (cur && !this.terminal(cur))
        this.unknown(a.id, {
          labelsDone: cur.labelsDone,
          code: "node_lost",
          message: `Node hat sich nicht innerhalb von ${this.config.unknownTimeoutSec} s zurückgemeldet`,
        });
    }, this.config.unknownTimeoutSec * 1000);
    t.unref();
    this.unknownTimers.set(a.jobId, t);
  }

  clearUnknownTimer(jobId: string) {
    const t = this.unknownTimers.get(jobId);
    if (t) clearTimeout(t);
    this.unknownTimers.delete(jobId);
  }

  /** Hub start: rendering → queued (re-render); dispatched → ready; printing → grace timer. */
  recover() {
    for (const j of this.db
      .select()
      .from(schema.jobs)
      .where(inArray(schema.jobs.state, ["rendering", "queued"]))
      .all()) {
      this.setState(this.db, j.id, "queued");
      void this.render(j.id);
    }
    for (const a of this.db
      .select()
      .from(schema.jobAttempts)
      .where(inArray(schema.jobAttempts.state, ["offered", "started"]))
      .all()) {
      if (a.state === "offered") this.backToReady(a.id, "hub_restart", "Hub-Neustart vor Start");
      else this.armUnknownTimer(a);
    }
  }

  stop() {
    for (const t of this.unknownTimers.values()) clearTimeout(t);
    this.unknownTimers.clear();
  }

  /** for tests/metrics */
  countByState(): Record<string, number> {
    const rows = this.db
      .select({ state: schema.jobs.state, n: sql<number>`count(*)` })
      .from(schema.jobs)
      .groupBy(schema.jobs.state)
      .all();
    return Object.fromEntries(rows.map((r) => [r.state, r.n]));
  }
}

function defaultTitle(doc: LabelDocument, data: Record<string, unknown>, name: string): string {
  for (const f of doc.fields) {
    const v = data[f.key];
    if (typeof v === "string" && v.trim()) return v.trim().split("\n")[0]!.slice(0, 80);
  }
  return name;
}

export type { Tx };
