// Label sets (D-169): POST /print/batch creates several jobs at once – different templates, sizes and printers – that
// belong together (e.g. every label of one server). All items are checked before the first job exists; on one printer
// the jobs come out in the order they were sent (JobService.nextReady); the set can be released, canceled and
// reprinted as a whole; `batch.completed` fires once every job is final.
import { and, asc, desc, eq, isNull, like, lt, or, type SQL } from "drizzle-orm";
import { canonicalJson } from "@tagwerk/label-format";
import { schema, type Db } from "../../db/index.ts";
import type { JobState } from "../../db/schema.ts";
import { sha256 } from "../../lib/crypto.ts";
import { AppError, conflict, notFound } from "../../lib/errors.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import { decodeCursor, encodeCursor, type Page } from "../../lib/pagination.ts";
import type { Principal } from "../auth/service.ts";
import type { EventBus } from "../events/bus.ts";
import type { BatchBody } from "./schemas.ts";
import type { JobDto, JobRow, JobService } from "./service.ts";

export type BatchRow = typeof schema.batches.$inferSelect;
const FINAL: JobState[] = ["completed", "failed", "unknown", "canceled"];

export type BatchState = "active" | "held" | "completed" | "finished_with_errors";

export interface BatchDto {
  id: string;
  title: string;
  source: BatchRow["source"];
  createdAt: string;
  finishedAt: string | null;
  reprintOf: string | null;
  state: BatchState;
  jobCount: number;
  labelCount: number;
  labelsDone: number;
  counts: Partial<Record<JobState, number>>;
  jobs: JobDto[];
}

export interface BatchItemError {
  index: number;
  code: string;
  message: string;
  details?: unknown;
}

export class BatchService {
  private db: Db;
  private bus: EventBus;
  private jobs: JobService;

  constructor(deps: { db: Db; bus: EventBus; jobs: JobService }) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.jobs = deps.jobs;
    // completion: the last job of a set reaching a final state closes the set once
    this.bus.subscribe((e) => {
      if (e.type !== "job.updated") return;
      const id = e.payload.batchId;
      if (typeof id === "string" && FINAL.includes(e.payload.state as JobState)) this.checkFinished(id);
    });
  }

  get(id: string): BatchRow | undefined {
    return this.db.select().from(schema.batches).where(eq(schema.batches.id, id)).get();
  }

  jobRows(batchId: string): JobRow[] {
    return this.db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.batchId, batchId))
      .orderBy(asc(schema.jobs.batchIndex))
      .all();
  }

  dto(b: BatchRow, rows = this.jobRows(b.id)): BatchDto {
    const counts: Partial<Record<JobState, number>> = {};
    for (const j of rows) counts[j.state] = (counts[j.state] ?? 0) + 1;
    const allFinal = rows.length > 0 && rows.every((j) => FINAL.includes(j.state));
    const state: BatchState = !allFinal
      ? counts.held
        ? "held"
        : "active"
      : rows.every((j) => j.state === "completed")
        ? "completed"
        : "finished_with_errors";
    return {
      id: b.id,
      title: b.title,
      source: b.source,
      createdAt: b.createdAt,
      finishedAt: b.finishedAt,
      reprintOf: b.reprintOf,
      state,
      jobCount: rows.length,
      labelCount: rows.reduce((n, j) => n + j.labelCount, 0),
      labelsDone: rows.reduce((n, j) => n + j.labelsDone, 0),
      counts,
      jobs: rows.map((j) => this.jobs.dto(j)),
    };
  }

  canSee(p: Principal, b: Pick<BatchRow, "userId" | "apiKeyId">): boolean {
    if (p.perms.has("jobs:manage")) return true;
    return p.kind === "user" ? b.userId === p.id : b.apiKeyId === p.id;
  }

  requireVisible(p: Principal, id: string): BatchRow {
    const b = this.get(id);
    if (!b || !this.canSee(p, b)) throw notFound("Satz");
    return b;
  }

  list(p: Principal, f: { mine?: boolean; limit?: number; cursor?: string; q?: string }): Page<BatchDto> {
    const conds: SQL[] = [];
    if (!p.perms.has("jobs:manage") || f.mine)
      conds.push(p.kind === "user" ? eq(schema.batches.userId, p.id) : eq(schema.batches.apiKeyId, p.id));
    if (f.q) conds.push(or(eq(schema.batches.id, f.q), sqlLike(f.q))!);
    const cur = decodeCursor<{ c: string; i: string }>(f.cursor);
    if (cur)
      conds.push(or(lt(schema.batches.createdAt, cur.c), and(eq(schema.batches.createdAt, cur.c), lt(schema.batches.id, cur.i)))!);
    const limit = f.limit ?? 20;
    const rows = this.db
      .select()
      .from(schema.batches)
      .where(and(...conds))
      .orderBy(desc(schema.batches.createdAt), desc(schema.batches.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map((b) => this.dto(b)),
      nextCursor: rows.length > limit && last ? encodeCursor({ c: last.createdAt, i: last.id }) : null,
    };
  }

  /** POST /print/batch. Returns { batch, created } (created=false for an idempotent replay). */
  create(body: BatchBody, principal: Principal, opts: { idempotencyKey?: string } = {}): { batch: BatchRow; created: boolean } {
    const scope = principal.kind === "user" ? `user:${principal.id}` : `api_key:${principal.id}`;
    const fingerprint = sha256(canonicalJson(body));
    if (opts.idempotencyKey) {
      if (opts.idempotencyKey.length > 200) throw new AppError(400, "validation_failed", "Idempotency-Key zu lang (max. 200)");
      const existing = this.db
        .select()
        .from(schema.batches)
        .where(and(eq(schema.batches.idempotencyScope, scope), eq(schema.batches.idempotencyKey, opts.idempotencyKey)))
        .get();
      if (existing) {
        if (existing.requestFingerprint !== fingerprint)
          throw new AppError(409, "idempotency_conflict", "Idempotency-Key wurde mit anderem Inhalt verwendet");
        return { batch: existing, created: false };
      }
    }

    // 1. every item is checked first – a set is created completely or not at all
    const errors: BatchItemError[] = [];
    body.items.forEach((item, index) => {
      try {
        this.jobs.precheck(item, principal);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        errors.push({ index, code: e.code, message: e.message, details: e.errors ?? e.diagnostics });
      }
    });
    if (errors.length)
      throw new AppError(422, "batch_invalid", `${errors.length} von ${body.items.length} Etiketten des Satzes sind ungültig: ${errors[0]!.message}`, {
        extensions: { items: errors },
        errors: errors.map((e) => ({ path: `items[${e.index}]`, code: e.code, message: e.message })),
      });

    // 2. the set and its jobs, in order
    const id = newId("bat");
    const source: BatchRow["source"] = principal.kind === "api_key" ? "api" : "studio";
    this.db
      .insert(schema.batches)
      .values({
        id,
        createdAt: nowIso(),
        title: (body.title ?? `Satz ${id.slice(-6)}`).slice(0, 200),
        source,
        userId: principal.kind === "user" ? principal.id : null,
        apiKeyId: principal.kind === "api_key" ? principal.id : null,
        jobCount: body.items.length,
        idempotencyScope: opts.idempotencyKey ? scope : null,
        idempotencyKey: opts.idempotencyKey ?? null,
        requestFingerprint: opts.idempotencyKey ? fingerprint : null,
      })
      .run();
    const created: string[] = [];
    try {
      body.items.forEach((item, index) => {
        const { job } = this.jobs.create(
          {
            ...item,
            confirmWarnings: item.confirmWarnings ?? body.confirmWarnings,
            title: item.title ?? (body.title ? `${body.title} · ${index + 1}/${body.items.length}` : undefined),
          },
          principal,
          { batch: { id, index } },
        );
        created.push(job.id);
      });
    } catch (e) {
      // should not happen after the precheck (e.g. a printer deleted in between): no half sets
      for (const jid of created) {
        try {
          this.jobs.cancel(principal, jid);
        } catch {
          /* already beyond cancel */
        }
      }
      throw e;
    }
    const batch = this.get(id)!;
    this.bus.emit("batch.created", this.summary(batch));
    return { batch, created: true };
  }

  /** Releases every held job of the set (each with the same rules as POST /jobs/{id}/release). */
  release(p: Principal, id: string, policy?: "fit" | "fill" | "ignore"): { released: string[]; failed: { jobId: string; code: string; message: string }[] } {
    this.requireVisible(p, id);
    const released: string[] = [];
    const failed: { jobId: string; code: string; message: string }[] = [];
    for (const j of this.jobRows(id).filter((x) => x.state === "held")) {
      try {
        this.jobs.release(p, j.id, policy);
        released.push(j.id);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        failed.push({ jobId: j.id, code: e.code, message: e.message });
      }
    }
    return { released, failed };
  }

  cancel(p: Principal, id: string): { canceled: string[] } {
    this.requireVisible(p, id);
    const canceled: string[] = [];
    // last first, so no later job of the set slips out while the earlier ones are canceled
    for (const j of this.jobRows(id).reverse()) {
      if (FINAL.includes(j.state) || j.state === "printing") continue;
      try {
        this.jobs.cancel(p, j.id);
        canceled.push(j.id);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
      }
    }
    return { canceled };
  }

  /** Reprints the whole set from the stored artifacts as a new set (jobs without artifact are reported). */
  reprint(p: Principal, id: string): { batch: BatchRow; skipped: { jobId: string; code: string; message: string }[] } {
    const b = this.requireVisible(p, id);
    const rows = this.jobRows(id);
    if (rows.some((j) => !FINAL.includes(j.state))) throw conflict("invalid_state", "Der Satz wird noch gedruckt");
    const nid = newId("bat");
    this.db
      .insert(schema.batches)
      .values({
        id: nid,
        createdAt: nowIso(),
        title: b.title,
        source: "reprint",
        userId: p.kind === "user" ? p.id : null,
        apiKeyId: p.kind === "api_key" ? p.id : null,
        jobCount: rows.length,
        reprintOf: b.id,
      })
      .run();
    const skipped: { jobId: string; code: string; message: string }[] = [];
    let index = 0;
    for (const j of rows) {
      try {
        this.jobs.reprint(p, j.id, { batch: { id: nid, index } });
        index++;
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        skipped.push({ jobId: j.id, code: e.code, message: e.message });
      }
    }
    if (index === 0) {
      this.db.delete(schema.batches).where(eq(schema.batches.id, nid)).run();
      throw conflict("artifact_expired", "Kein Etikett des Satzes kann nachgedruckt werden");
    }
    this.db.update(schema.batches).set({ jobCount: index }).where(eq(schema.batches.id, nid)).run();
    const nb = this.get(nid)!;
    this.bus.emit("batch.created", this.summary(nb));
    return { batch: nb, skipped };
  }

  /** event payload: the set without its jobs, plus the owner for the SSE visibility filter */
  private summary(b: BatchRow): Record<string, unknown> {
    const { jobs: _jobs, ...rest } = this.dto(b);
    return { ...rest, userId: b.userId, apiKeyId: b.apiKeyId };
  }

  private checkFinished(id: string) {
    const b = this.get(id);
    if (!b || b.finishedAt) return;
    const rows = this.jobRows(id);
    if (rows.length < b.jobCount || !rows.every((j) => FINAL.includes(j.state))) return;
    const res = this.db
      .update(schema.batches)
      .set({ finishedAt: nowIso() })
      .where(and(eq(schema.batches.id, id), isNull(schema.batches.finishedAt)))
      .run();
    if (res.changes === 0) return;
    this.bus.emit("batch.completed", this.summary(this.get(id)!));
  }
}

const sqlLike = (q: string) => like(schema.batches.title, `%${q}%`);
