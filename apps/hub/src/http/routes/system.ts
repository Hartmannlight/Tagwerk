import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { Registry, Gauge, collectDefaultMetrics } from "prom-client";
import type { Hub } from "../../hub.ts";
import { forbidden, unauthorized } from "../../lib/errors.ts";
import { safeEqualHex, sha256 } from "../../lib/crypto.ts";
import type { HubEvent } from "../../modules/events/bus.ts";
import type { Principal } from "../../modules/auth/service.ts";
import { createReadStream, rmSync } from "node:fs";
import { join } from "node:path";
import { createBackup } from "../../modules/backup/service.ts";
import { HUB_VERSION } from "../../modules/nodes/gateway.ts";
import { need } from "../guard.ts";

/** Event visibility (spec 6.4): without jobs:manage only own jobs and label sets. */
function visible(p: Principal, e: HubEvent): boolean {
  if (!e.type.startsWith("job.") && !e.type.startsWith("batch.")) return true;
  if (p.perms.has("jobs:manage")) return true;
  const pl = e.payload as { userId?: string | null; apiKeyId?: string | null };
  return p.kind === "user" ? pl.userId === p.id : pl.apiKeyId === p.id;
}

export function systemRoutes(app: FastifyInstance, hub: Hub) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  // statistics (spec 6 "Statistik", 10.8)
  const period = z.object({ from: z.string().optional(), to: z.string().optional() });
  r.get("/stats/summary", { schema: { tags: ["stats"], querystring: period } }, async (req) => {
    need(req, "stats:read");
    return hub.stats.summary(req.query.from, req.query.to);
  });
  r.get(
    "/stats/breakdown",
    { schema: { tags: ["stats"], querystring: period.extend({ by: z.enum(["printer", "template", "roll", "user", "apiKey", "source"]) }) } },
    async (req) => {
      need(req, "stats:read");
      return hub.stats.breakdown(req.query.by, req.query.from, req.query.to);
    },
  );
  r.get("/stats/rolls", { schema: { tags: ["stats"], querystring: z.object({ windowDays: z.coerce.number().int().min(1).max(365).optional() }) } }, async (req) => {
    need(req, "stats:read");
    return hub.stats.rolls(req.query.windowDays);
  });
  r.get("/settings", { schema: { tags: ["admin"] } }, async (req) => {
    need(req);
    return { ...hub.settings.get(), zplPreview: hub.zplPreview.available };
  });
  r.patch(
    "/settings",
    {
      schema: {
        tags: ["admin"],
        body: z.object({
          hubName: z.string().min(1).max(100).optional(),
          locale: z.enum(["de", "en"]).optional(),
          timeZone: z.string().optional(),
          allowRemoteImages: z.boolean().optional(),
          showTestPrinter: z.boolean().optional(),
          defaultMaxLabelsPerJob: z.number().int().min(1).max(100000).optional(),
          ippMaxLabelsPerJob: z.number().int().min(1).max(100000).optional(),
          allowPrivateWebhookTargets: z.boolean().optional(),
          apiKeyRateLimitPerMinute: z.number().int().min(1).max(100000).optional(),
          kioskPrinterIds: z.array(z.string()).max(100).optional(),
          kioskTemplateIds: z.array(z.string()).max(500).optional(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "admin");
      hub.settings.set(req.body);
      hub.audit.log(p, "settings.update", {}, req.body);
      return hub.settings.get();
    },
  );

  r.get(
    "/audit",
    {
      schema: {
        tags: ["admin"],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(500).optional(),
          cursor: z.string().optional(),
          action: z.string().max(64).optional(),
          actor: z.string().max(64).optional(),
        }),
      },
    },
    async (req) => {
      need(req, "admin");
      return hub.audit.list(req.query);
    },
  );

  // ------------------------------------------------------------------ SSE (spec 6.4)
  r.get(
    "/events",
    {
      schema: {
        tags: ["events"],
        querystring: z.object({
          types: z.string().optional(),
          lastEventId: z.coerce.number().int().optional(),
        }),
      },
    },
    async (req, reply) => {
      const p = need(req);
      const prefixes = req.query.types
        ?.split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const match = (e: HubEvent) =>
        (!prefixes || prefixes.some((pre) => e.type === pre || e.type.startsWith(`${pre}.`))) &&
        visible(p, e);
      const lastId = Number(req.headers["last-event-id"] ?? req.query.lastEventId ?? NaN);
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "X-Request-Id": String(req.id),
      });
      const write = (e: HubEvent) => {
        if (!match(e)) return;
        res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e.payload)}\n\n`);
      };
      res.write(`retry: 3000\n: connected\n\n`);
      if (Number.isFinite(lastId)) for (const e of hub.bus.since(lastId)) write(e);
      const unsub = hub.bus.subscribe(write);
      const hb = setInterval(() => res.write(`: hb\n\n`), 15_000);
      hb.unref();
      req.raw.on("close", () => {
        clearInterval(hb);
        unsub();
      });
    },
  );

  // ------------------------------------------------------------------ health & metrics (spec 6.3, 13)
  // spec 13.5 / ADM-04: consistent backup while running, streamed as download
  r.post("/backup", { schema: { tags: ["admin"] } }, async (req, reply) => {
    const p = need(req, "admin");
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const file = join(hub.config.dataDir, "tmp", `download-${stamp}-${process.pid}.tar.zst`);
    const manifest = await createBackup({ dataDir: hub.config.dataDir, sqlite: hub.sqlite, version: HUB_VERSION, outFile: file });
    hub.audit.log(p, "backup.create", { type: "hub", id: "backup" }, { files: manifest.files.length }, req.ip);
    const stream = createReadStream(file);
    stream.on("close", () => rmSync(file, { force: true }));
    return reply
      .header("Content-Type", "application/zstd")
      .header("Content-Disposition", `attachment; filename="tagwerk-backup-${stamp}.tar.zst"`)
      .send(stream);
  });

  r.get("/healthz", { config: { public: true }, schema: { tags: ["system"] } }, async () => ({ ok: true }));
  r.get("/readyz", { config: { public: true }, schema: { tags: ["system"] } }, async (_req, reply) => {
    try {
      hub.sqlite.prepare("SELECT 1").get();
      await Promise.race([
        hub.pool.warm(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("render workers not ready")), 10_000)),
      ]);
      return { ok: true, db: true, renderWorkers: hub.pool.size };
    } catch (e) {
      return reply.code(503).send({ ok: false, error: String((e as Error).message) });
    }
  });

  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: "tagwerk_" });
  new Gauge({
    name: "tagwerk_jobs",
    help: "Jobs by state",
    labelNames: ["state"],
    registers: [registry],
    collect() {
      this.reset();
      for (const [state, n] of Object.entries(hub.jobs.countByState())) this.set({ state }, n);
    },
  });
  new Gauge({
    name: "tagwerk_nodes_connected",
    help: "Connected nodes",
    registers: [registry],
    collect() {
      this.set(hub.gateway.connectedNodeIds().length);
    },
  });
  new Gauge({
    name: "tagwerk_render_queue",
    help: "Queued render tasks",
    registers: [registry],
    collect() {
      this.set(hub.pool.queued);
    },
  });

  r.get("/metrics", { config: { public: true }, schema: { tags: ["system"] } }, async (req, reply) => {
    const auth = req.headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const tokenOk =
      !!hub.config.metricsToken &&
      token.length > 0 &&
      safeEqualHex(sha256(token), sha256(hub.config.metricsToken));
    if (!tokenOk) {
      if (!req.principal) throw unauthorized();
      if (!req.principal.perms.has("admin")) throw forbidden();
    }
    return reply.type(registry.contentType).send(await registry.metrics());
  });
}
