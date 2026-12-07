// Webhooks (spec 6.5, INT-05): events from the outbox (5.2 `events`) are delivered to subscribed URLs with an HMAC
// signature; failed deliveries are retried exponentially, then marked `failed` (manual redelivery possible).
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { and, desc, eq, lt, lte } from "drizzle-orm";
import type { Logger } from "pino";
import { schema, type Db } from "../../db/index.ts";
import { randomBase62 } from "../../lib/crypto.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import type { SecretBox } from "../../lib/secrets.ts";
import type { EventBus, HubEvent } from "../events/bus.ts";
import type { SettingsService } from "../settings/service.ts";

export type WebhookRow = typeof schema.webhooks.$inferSelect;
export type DeliveryRow = typeof schema.webhookDeliveries.$inferSelect;

/** retry delays after the 1st…6th failed attempt (spec 6.5) */
export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000, 86_400_000];
export const DELIVERY_TIMEOUT_MS = 10_000;
/** event types a webhook can subscribe to (spec 6.4) plus "*" */
export const WEBHOOK_EVENTS = [
  "*",
  "job.created",
  "job.updated",
  "job.progress",
  "batch.created",
  "batch.completed",
  "printer.updated",
  "printer.settings_result",
  "media.low",
  "media.empty",
  "node.connected",
  "node.disconnected",
  "template.updated",
] as const;

export interface WebhookInput {
  name: string;
  url: string;
  events: string[];
  enabled?: boolean;
}

/** `t=<unix>,v1=<hex(HMAC-SHA256(secret, t + "." + body))>` */
export function signature(secret: string, body: string, t: number): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** loopback, RFC 1918, link-local, CGNAT, ULA – targets that are blocked when private targets are disallowed */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fe80:") || v.startsWith("fc") || v.startsWith("fd");
}

function checkUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new AppError(422, "validation_failed", "Ungültige URL", { errors: [{ path: "url", code: "invalid_url", message: "ungültige URL" }] });
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw new AppError(422, "validation_failed", "Nur http(s)-URLs", { errors: [{ path: "url", code: "invalid_url", message: "nur http(s)" }] });
  if (u.username || u.password)
    throw new AppError(422, "validation_failed", "Zugangsdaten gehören nicht in die URL", { errors: [{ path: "url", code: "invalid_url", message: "keine Zugangsdaten in der URL" }] });
  return u;
}

export interface DeliveryResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
}

export class WebhookService {
  private db: Db;
  private bus: EventBus;
  private secrets: SecretBox;
  private settings: SettingsService;
  private log: Logger;
  private fetchImpl: typeof fetch;
  private unsubscribe: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inflight = new Set<string>();
  private lastPrune = 0;

  constructor(deps: { db: Db; bus: EventBus; secrets: SecretBox; settings: SettingsService; log: Logger; fetchImpl?: typeof fetch }) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.secrets = deps.secrets;
    this.settings = deps.settings;
    this.log = deps.log.child({ mod: "webhooks" });
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  // ------------------------------------------------------------------------------------------ CRUD
  list(): WebhookRow[] {
    return this.db.select().from(schema.webhooks).orderBy(schema.webhooks.name).all();
  }
  require(id: string): WebhookRow {
    const w = this.db.select().from(schema.webhooks).where(eq(schema.webhooks.id, id)).get();
    if (!w) throw notFound(`Webhook "${id}"`);
    return w;
  }

  /** The secret is returned only here (and on rotation). */
  create(input: WebhookInput, createdBy: string | null): { webhook: WebhookRow; secret: string } {
    checkUrl(input.url);
    const secret = `whsec_${randomBase62(32)}`;
    const row = {
      id: newId("whk"),
      name: input.name,
      url: input.url,
      secretEnc: this.secrets.encrypt(secret),
      events: input.events,
      enabled: input.enabled ?? true,
      createdBy,
      createdAt: nowIso(),
    };
    this.db.insert(schema.webhooks).values(row).run();
    return { webhook: row, secret };
  }

  update(id: string, patch: Partial<WebhookInput>): WebhookRow {
    const w = this.require(id);
    if (patch.url !== undefined) checkUrl(patch.url);
    const set: Partial<WebhookRow> = {};
    for (const k of ["name", "url", "events", "enabled"] as const) if (patch[k] !== undefined) (set as Record<string, unknown>)[k] = patch[k];
    if (Object.keys(set).length) this.db.update(schema.webhooks).set(set).where(eq(schema.webhooks.id, w.id)).run();
    return this.require(w.id);
  }

  rotateSecret(id: string): string {
    const w = this.require(id);
    const secret = `whsec_${randomBase62(32)}`;
    this.db.update(schema.webhooks).set({ secretEnc: this.secrets.encrypt(secret) }).where(eq(schema.webhooks.id, w.id)).run();
    return secret;
  }

  remove(id: string) {
    const w = this.require(id);
    this.db.delete(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.webhookId, w.id)).run();
    this.db.delete(schema.webhooks).where(eq(schema.webhooks.id, w.id)).run();
  }

  dto(w: WebhookRow) {
    const last = this.db
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.webhookId, w.id))
      .orderBy(desc(schema.webhookDeliveries.createdAt))
      .limit(1)
      .get();
    const failed = this.db
      .select({ id: schema.webhookDeliveries.id })
      .from(schema.webhookDeliveries)
      .where(and(eq(schema.webhookDeliveries.webhookId, w.id), eq(schema.webhookDeliveries.state, "failed")))
      .all().length;
    return {
      id: w.id,
      name: w.name,
      url: w.url,
      events: w.events,
      enabled: w.enabled,
      createdAt: w.createdAt,
      lastDelivery: last ? this.deliveryDto(last) : null,
      failedDeliveries: failed,
    };
  }

  deliveries(webhookId: string, limit = 50): DeliveryRow[] {
    this.require(webhookId);
    return this.db
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.webhookId, webhookId))
      .orderBy(desc(schema.webhookDeliveries.createdAt))
      .limit(Math.min(200, limit))
      .all();
  }

  deliveryDto(d: DeliveryRow) {
    const ev = this.db.select({ id: schema.events.id, type: schema.events.type }).from(schema.events).where(eq(schema.events.seq, d.eventSeq)).get();
    return {
      id: d.id,
      eventId: ev?.id ?? null,
      eventType: ev?.type ?? null,
      attempt: d.attempt,
      state: d.state,
      nextAttemptAt: d.nextAttemptAt,
      responseStatus: d.responseStatus,
      error: d.error,
      createdAt: d.createdAt,
    };
  }

  /** Manual redelivery of a failed (or pending) delivery: due now, attempt counter starts over. */
  redeliver(webhookId: string, deliveryId: string) {
    const d = this.db
      .select()
      .from(schema.webhookDeliveries)
      .where(and(eq(schema.webhookDeliveries.id, deliveryId), eq(schema.webhookDeliveries.webhookId, webhookId)))
      .get();
    if (!d) throw notFound(`Zustellung "${deliveryId}"`);
    this.db
      .update(schema.webhookDeliveries)
      .set({ state: "pending", attempt: 0, nextAttemptAt: nowIso(), error: null })
      .where(eq(schema.webhookDeliveries.id, d.id))
      .run();
    this.kick();
    return this.deliveryDto(this.db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.id, d.id)).get()!);
  }

  /** POST /webhooks/{id}/test: a synthetic `webhook.test` event, sent now, not recorded as delivery. */
  async test(id: string): Promise<DeliveryResult> {
    const w = this.require(id);
    const body = JSON.stringify({ id: newId("evt"), type: "webhook.test", createdAt: nowIso(), data: { webhookId: w.id, name: w.name } });
    return this.send(w, body, JSON.parse(body).id as string);
  }

  // ------------------------------------------------------------------------------------------ delivery
  start(intervalMs = 5_000) {
    if (this.unsubscribe) return;
    this.unsubscribe = this.bus.subscribe((e) => this.enqueue(e));
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref();
    this.kick();
  }

  stop() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private matches(w: WebhookRow, type: string) {
    return w.enabled && (w.events.includes("*") || w.events.includes(type));
  }

  private enqueue(e: HubEvent) {
    const hooks = this.list().filter((w) => this.matches(w, e.type));
    if (!hooks.length) return;
    const now = nowIso();
    for (const w of hooks)
      this.db
        .insert(schema.webhookDeliveries)
        .values({ id: newId("dlv"), webhookId: w.id, eventSeq: e.seq, attempt: 0, state: "pending", nextAttemptAt: now, createdAt: now })
        .run();
    this.kick();
  }

  /** Sends all due deliveries (each at most once at a time). */
  kick() {
    const due = this.db
      .select()
      .from(schema.webhookDeliveries)
      .where(and(eq(schema.webhookDeliveries.state, "pending"), lte(schema.webhookDeliveries.nextAttemptAt, nowIso())))
      .orderBy(schema.webhookDeliveries.nextAttemptAt)
      .limit(50)
      .all();
    for (const d of due) if (!this.inflight.has(d.id)) void this.attempt(d);
    if (Date.now() - this.lastPrune > 3_600_000) {
      this.lastPrune = Date.now();
      // spec 5.7: deliveries are kept 30 days
      this.db.delete(schema.webhookDeliveries).where(lt(schema.webhookDeliveries.createdAt, new Date(Date.now() - 30 * 86_400_000).toISOString())).run();
    }
  }

  /** Waits until no delivery is due or in flight (tests). */
  async idle(timeoutMs = 15_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      this.kick();
      const due = this.db
        .select({ id: schema.webhookDeliveries.id })
        .from(schema.webhookDeliveries)
        .where(and(eq(schema.webhookDeliveries.state, "pending"), lte(schema.webhookDeliveries.nextAttemptAt, nowIso())))
        .all();
      if (!due.length && !this.inflight.size) return;
      if (Date.now() > end) throw new Error("webhooks not idle");
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private async attempt(d: DeliveryRow) {
    this.inflight.add(d.id);
    try {
      const w = this.db.select().from(schema.webhooks).where(eq(schema.webhooks.id, d.webhookId)).get();
      const ev = this.db.select().from(schema.events).where(eq(schema.events.seq, d.eventSeq)).get();
      if (!w || !ev) {
        this.db.update(schema.webhookDeliveries).set({ state: "failed", error: !w ? "webhook_deleted" : "event_expired", nextAttemptAt: null }).where(eq(schema.webhookDeliveries.id, d.id)).run();
        return;
      }
      const body = JSON.stringify({ id: ev.id, type: ev.type, createdAt: ev.createdAt, data: ev.payload });
      const res = await this.send(w, body, ev.id);
      const attempt = d.attempt + 1;
      if (res.ok) {
        this.db.update(schema.webhookDeliveries).set({ state: "delivered", attempt, responseStatus: res.status, error: null, nextAttemptAt: null }).where(eq(schema.webhookDeliveries.id, d.id)).run();
        return;
      }
      const delay = RETRY_DELAYS_MS[attempt - 1];
      this.db
        .update(schema.webhookDeliveries)
        .set({
          attempt,
          responseStatus: res.status,
          error: res.error,
          state: delay === undefined ? "failed" : "pending",
          nextAttemptAt: delay === undefined ? null : new Date(Date.now() + delay).toISOString(),
        })
        .where(eq(schema.webhookDeliveries.id, d.id))
        .run();
      this.log.warn({ webhookId: w.id, deliveryId: d.id, attempt, status: res.status, error: res.error }, "webhook delivery failed");
    } catch (e) {
      this.log.error({ err: e, deliveryId: d.id }, "webhook delivery crashed");
    } finally {
      this.inflight.delete(d.id);
    }
  }

  private async send(w: WebhookRow, body: string, eventId: string): Promise<DeliveryResult> {
    const started = Date.now();
    const done = (ok: boolean, status: number | null, error: string | null): DeliveryResult => ({ ok, status, error, durationMs: Date.now() - started });
    try {
      const u = checkUrl(w.url);
      if (!this.settings.get().allowPrivateWebhookTargets) {
        const host = u.hostname.replace(/^\[|\]$/g, "");
        const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
        if (addrs.some(isPrivateAddress)) return done(false, null, "private_target_blocked");
      }
      const secret = this.secrets.decrypt(w.secretEnc);
      const t = Math.floor(Date.now() / 1000);
      const r = await this.fetchImpl(w.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "Tagwerk-Webhook/1",
          "Tagwerk-Signature": signature(secret, body, t),
          "Tagwerk-Event-Id": eventId,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      // the response body is not processed (spec 12)
      await r.body?.cancel().catch(() => undefined);
      return r.status >= 200 && r.status < 300 ? done(true, r.status, null) : done(false, r.status, `http_${r.status}`);
    } catch (e) {
      const err = e as Error;
      return done(false, null, err.name === "TimeoutError" ? "timeout" : (err.message || "network_error").slice(0, 200));
    }
  }
}
