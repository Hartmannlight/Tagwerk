import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ConnectionSchema } from "@tagwerk/protocol";
import type { Hub } from "../../hub.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import { schema } from "../../db/index.ts";
import { eq } from "drizzle-orm";
import { need } from "../guard.ts";

const Id = z.object({ id: z.string() });

export function printerRoutes(app: FastifyInstance, hub: Hub) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    "/printers",
    { schema: { tags: ["printers"], querystring: z.object({ all: z.coerce.boolean().optional() }) } },
    async (req) => {
      const p = need(req);
      let rows = hub.printers.list({ includeUnadopted: !!req.query.all && p.perms.has("printers:manage") });
      if (!hub.settings.get().showTestPrinter)
        rows = rows.filter((x) => !(x.driver === "virtual" && x.nodeId === "nod_local"));
      if (p.kind === "api_key" && p.printerIds) rows = rows.filter((x) => p.printerIds!.includes(x.id));
      // D-172: a kiosk user sees only the printers released for the kiosk
      if (p.kind === "user" && p.user.role === "kiosk") {
        const ids = hub.settings.get().kioskPrinterIds;
        rows = rows.filter((x) => ids.includes(x.id));
      }
      return { items: rows.map((x) => hub.printers.dto(x)), nextCursor: null };
    },
  );

  r.get("/printers/:id", { schema: { tags: ["printers"], params: Id } }, async (req) => {
    need(req);
    return hub.printers.dto(hub.printers.require(req.params.id));
  });

  r.post(
    "/printers",
    {
      schema: {
        tags: ["printers"],
        body: z.object({
          nodeId: z.string(),
          driver: z.string(),
          connection: ConnectionSchema,
          name: z.string().min(1).max(100),
        }),
      },
    },
    async (req, reply) => {
      const p = need(req, "printers:manage");
      if (!hub.nodes.get(req.body.nodeId)) throw notFound("Node");
      const row = hub.printers.createManual({
        ...req.body,
        connection: req.body.connection as Record<string, unknown>,
      });
      hub.audit.log(p, "printer.create", { type: "printer", id: row.id });
      return reply.code(201).send(hub.printers.dto(row));
    },
  );

  r.patch(
    "/printers/:id",
    {
      schema: {
        tags: ["printers"],
        params: Id,
        body: z.object({
          name: z.string().min(1).max(100).optional(),
          location: z.string().max(200).nullable().optional(),
          calibrationOffsetXMm: z.number().min(-20).max(20).optional(),
          calibrationOffsetYMm: z.number().min(-20).max(20).optional(),
          outputRotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
          autoRotateDirection: z.enum(["cw", "ccw"]).optional(),
          // spec 8.2: admin overrides for capabilities that are not detected reliably; null removes all overrides
          capabilityOverrides: z
            .object({
              dpi: z.number().int().min(100).max(1200),
              printWidthDots: z.number().int().min(8).max(10000),
              maxLengthDots: z.number().int().min(8),
              mediaAlignment: z.enum(["left", "center"]),
              thermalTransfer: z.boolean(),
              cutter: z.boolean(),
              peeler: z.boolean(),
            })
            .partial()
            .strict()
            .nullable()
            .optional(),
          maxLabelsPerJob: z.number().int().min(1).max(100000).nullable().optional(),
          mismatchPolicy: z.enum(["hold", "fit", "fill", "ignore"]).optional(),
          enabled: z.boolean().optional(),
          isDefault: z.boolean().optional(),
          jobSettings: z.record(z.string(), z.unknown()).optional(),
          continuousDefaultLengthMm: z.number().min(5).max(1000).optional(),
          // system printer (spec 9.8)
          ippEnabled: z.boolean().optional(),
          ippSlug: z
            .string()
            .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "nur a–z, 0–9 und Bindestrich, max. 40 Zeichen")
            .optional(),
          ippAccess: z.enum(["lan", "basic", "open"]).optional(),
          ippDefaultPolicy: z.enum(["fit", "fill", "ignore"]).optional(),
          ippDither: z.enum(["auto", "threshold", "floyd-steinberg", "atkinson"]).optional(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "printers:manage");
      const row = hub.printers.patch(req.params.id, req.body);
      hub.audit.log(p, "printer.update", { type: "printer", id: row.id }, req.body);
      return hub.printers.dto(row);
    },
  );

  r.post(
    "/printers/:id/adopt",
    {
      schema: {
        tags: ["printers"],
        params: Id,
        body: z
          .object({ name: z.string().min(1).max(100).optional(), location: z.string().nullable().optional() })
          .optional(),
      },
    },
    async (req) => {
      const p = need(req, "printers:manage");
      const row = hub.printers.adopt(req.params.id, req.body ?? {});
      hub.audit.log(p, "printer.adopt", { type: "printer", id: row.id });
      return hub.printers.dto(row);
    },
  );

  r.delete("/printers/:id", { schema: { tags: ["printers"], params: Id } }, async (req, reply) => {
    const p = need(req, "printers:manage");
    hub.printers.remove(req.params.id);
    hub.audit.log(p, "printer.delete", { type: "printer", id: req.params.id });
    return reply.code(204).send();
  });

  r.post("/printers/:id/pause", { schema: { tags: ["printers"], params: Id } }, async (req) => {
    need(req, "rolls:change");
    hub.printers.setPaused(req.params.id, true);
    return hub.printers.dto(hub.printers.require(req.params.id));
  });
  r.post("/printers/:id/resume", { schema: { tags: ["printers"], params: Id } }, async (req) => {
    need(req, "rolls:change");
    hub.printers.setPaused(req.params.id, false);
    hub.dispatcher.kick();
    return hub.printers.dto(hub.printers.require(req.params.id));
  });

  r.put(
    "/printers/:id/roll",
    {
      schema: {
        tags: ["printers"],
        params: Id,
        body: z.object({
          rollId: z.string().optional(),
          newRoll: z
            .object({
              profileId: z.string(),
              label: z.string().max(100).optional(),
              quantity: z.number().positive().optional(),
              warnThreshold: z.number().min(0).optional(),
            })
            .optional(),
          previousRollState: z.enum(["stock", "empty"]).optional(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "rolls:change");
      hub.printers.require(req.params.id);
      const roll = hub.media.loadRoll(req.params.id, req.body);
      hub.audit.log(p, "printer.roll_change", { type: "printer", id: req.params.id }, { rollId: roll.id });
      hub.printers.emitUpdated(req.params.id);
      hub.dispatcher.kick();
      return hub.printers.dto(hub.printers.require(req.params.id));
    },
  );

  // settings (spec 6.3): async apply via node, result per SSE printer.settings_result
  r.get("/printers/:id/settings", { schema: { tags: ["printers"], params: Id } }, async (req) => {
    need(req);
    const pr = hub.printers.require(req.params.id);
    return {
      schema: pr.settingsSchema,
      values: pr.observedSettings ?? {},
      observedAt: pr.observedSettingsAt,
      jobSettings: pr.jobSettings,
    };
  });
  r.post("/printers/:id/settings/read", { schema: { tags: ["printers"], params: Id } }, async (req) => {
    need(req, "printers:manage");
    const pr = hub.printers.require(req.params.id);
    if (!pr.nodeId) throw new AppError(409, "printer_offline", "Drucker hat keinen Node");
    const res = await hub.gateway
      .request(pr.nodeId, "settings.read", { printerId: pr.id })
      .catch((e: Error & { code?: string }) => {
        throw new AppError(409, e.code ?? "printer_offline", e.message);
      });
    if (res.t !== "settings.values") throw new AppError(502, "node_error", JSON.stringify(res.p));
    const p = res.p as { values: Record<string, unknown>; at: string };
    hub.printers.setObservedSettings(pr.id, p.values, p.at);
    return { values: p.values, observedAt: p.at };
  });
  r.put(
    "/printers/:id/settings",
    {
      schema: {
        tags: ["printers"],
        params: Id,
        body: z.object({
          values: z.record(z.string(), z.unknown()),
          persist: z.boolean().default(false),
          expectedObservedAt: z.string().nullable().optional(),
        }),
      },
    },
    async (req, reply) => {
      const p = need(req, "printers:manage");
      const pr = hub.printers.require(req.params.id);
      // x-scope "job" (spec 8.4): stored by the hub and sent with every job; everything else goes to the device
      const props = ((pr.settingsSchema as { properties?: Record<string, { "x-scope"?: string }> })
        .properties ?? {}) as Record<string, { "x-scope"?: string }>;
      const jobValues = Object.fromEntries(
        Object.entries(req.body.values).filter(([k]) => props[k]?.["x-scope"] === "job"),
      );
      const deviceValues = Object.fromEntries(
        Object.entries(req.body.values).filter(([k]) => props[k]?.["x-scope"] !== "job"),
      );
      if (Object.keys(jobValues).length > 0) {
        hub.printers.patch(pr.id, { jobSettings: { ...(pr.jobSettings ?? {}), ...jobValues } });
        hub.audit.log(p, "printer.job_settings", { type: "printer", id: pr.id }, { values: jobValues });
        hub.printers.emitUpdated(pr.id);
      }
      if (Object.keys(deviceValues).length === 0) {
        hub.bus.emit("printer.settings_result", {
          changeId: null,
          printerId: pr.id,
          state: "applied",
          readback: jobValues,
          persisted: "not_requested",
        });
        return reply
          .code(200)
          .send({ id: null, state: "applied", jobSettings: { ...(pr.jobSettings ?? {}), ...jobValues } });
      }
      if (!pr.nodeId || !hub.gateway.isOnline(pr.nodeId))
        throw new AppError(409, "printer_offline", "Drucker ist offline");
      if (req.body.expectedObservedAt !== undefined && req.body.expectedObservedAt !== pr.observedSettingsAt)
        throw new AppError(
          409,
          "settings_stale",
          "Einstellungen wurden zwischenzeitlich geändert – bitte neu laden",
        );
      const id = newId("chg");
      hub.db
        .insert(schema.printerSettingChanges)
        .values({
          id,
          printerId: pr.id,
          requested: deviceValues,
          persist: req.body.persist,
          state: "pending",
          createdBy: p.kind === "user" ? p.id : null,
          createdAt: nowIso(),
        })
        .run();
      hub.gateway.send(pr.nodeId, "settings.apply", {
        changeId: id,
        printerId: pr.id,
        values: deviceValues,
        persist: req.body.persist,
      });
      hub.audit.log(
        p,
        "printer.settings_apply",
        { type: "printer", id: pr.id },
        { changeId: id, values: req.body.values, persist: req.body.persist },
      );
      return reply.code(202).send({ id, state: "pending" });
    },
  );
  hub.gateway.onSettingsApplied = (res) => {
    const row = hub.db
      .select()
      .from(schema.printerSettingChanges)
      .where(eq(schema.printerSettingChanges.id, res.changeId))
      .get();
    if (!row) return;
    hub.db
      .update(schema.printerSettingChanges)
      .set({ state: res.state, readback: res.readback, error: res.error ?? null, finishedAt: nowIso() })
      .where(eq(schema.printerSettingChanges.id, res.changeId))
      .run();
    hub.printers.setObservedSettings(row.printerId, res.readback, nowIso());
    hub.bus.emit("printer.settings_result", { ...res, printerId: row.printerId });
  };

  r.post(
    "/printers/:id/actions/:action",
    {
      schema: {
        tags: ["printers"],
        params: z.object({ id: z.string(), action: z.string() }),
        body: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async (req) => {
      const p = need(req, "printers:manage");
      const pr = hub.printers.require(req.params.id);
      if (!pr.nodeId) throw new AppError(409, "printer_offline", "Drucker hat keinen Node");
      const res = await hub.gateway
        .request(
          pr.nodeId,
          "action.run",
          { actionId: newId("act"), printerId: pr.id, action: req.params.action, params: req.body ?? {} },
          60_000,
        )
        .catch((e: Error & { code?: string }) => {
          throw new AppError(409, e.code ?? "printer_offline", e.message);
        });
      hub.audit.log(p, "printer.action", { type: "printer", id: pr.id }, { action: req.params.action });
      return res.p;
    },
  );

  // media
  r.get("/media-profiles", { schema: { tags: ["media"] } }, async (req) => {
    need(req);
    return { items: hub.media.profiles(), nextCursor: null };
  });
  const ProfileBody = z.object({
    name: z.string().min(1).max(100),
    widthMm: z.number().positive().max(300),
    lengthMm: z.number().positive().max(3000).nullable(),
    gapMm: z.number().min(0).max(50).default(0),
    sensing: z.enum(["gap", "mark", "continuous"]),
    material: z.enum(["direct_thermal", "thermal_transfer"]).default("direct_thermal"),
    cornerRadiusMm: z.number().min(0).max(20).default(0),
    color: z.string().default("#ffffff"),
    vendorSku: z.string().nullable().default(null),
    labelsPerRoll: z.number().int().positive().nullable().default(null),
    rollLengthMm: z.number().positive().nullable().default(null),
    priceCents: z.number().int().min(0).nullable().default(null),
    notes: z.string().nullable().default(null),
  });
  r.post("/media-profiles", { schema: { tags: ["media"], body: ProfileBody } }, async (req, reply) => {
    need(req, "printers:manage");
    return reply.code(201).send(hub.media.createProfile(req.body));
  });
  r.patch(
    "/media-profiles/:id",
    {
      schema: {
        tags: ["media"],
        params: Id,
        body: ProfileBody.partial().extend({ archived: z.boolean().optional() }),
      },
    },
    async (req) => {
      need(req, "printers:manage");
      return hub.media.patchProfile(req.params.id, req.body);
    },
  );
  r.get(
    "/media-rolls",
    {
      schema: {
        tags: ["media"],
        querystring: z.object({
          status: z.enum(["stock", "loaded", "empty"]).optional(),
          printer: z.string().optional(),
        }),
      },
    },
    async (req) => {
      need(req);
      return {
        items: hub.media.rolls({ status: req.query.status, printerId: req.query.printer }),
        nextCursor: null,
      };
    },
  );
  r.post(
    "/media-rolls",
    {
      schema: {
        tags: ["media"],
        body: z.object({
          profileId: z.string(),
          label: z.string().max(100).optional(),
          quantity: z.number().positive().optional(),
          warnThreshold: z.number().min(0).optional(),
        }),
      },
    },
    async (req, reply) => {
      need(req, "rolls:change");
      return reply.code(201).send(hub.media.createRoll(req.body));
    },
  );

  // counters
  r.get("/counters", { schema: { tags: ["counters"] } }, async (req) => {
    need(req, "templates:read");
    return { items: hub.counters.list(), nextCursor: null };
  });
  r.post(
    "/counters",
    {
      schema: {
        tags: ["counters"],
        body: z.object({
          name: z.string(),
          value: z.number().int().optional(),
          step: z.number().int().min(1).optional(),
          prefix: z.string().max(20).optional(),
          pad: z.number().int().min(0).max(12).optional(),
        }),
      },
    },
    async (req, reply) => {
      need(req, "templates:write");
      return reply.code(201).send(hub.counters.create(req.body));
    },
  );
  r.patch(
    "/counters/:name",
    {
      schema: {
        tags: ["counters"],
        params: z.object({ name: z.string() }),
        body: z.object({
          value: z.number().int().optional(),
          step: z.number().int().min(1).optional(),
          prefix: z.string().max(20).optional(),
          pad: z.number().int().min(0).max(12).optional(),
        }),
      },
    },
    async (req) => {
      const p = req.body.value !== undefined ? need(req, "admin") : need(req, "templates:write");
      const c = hub.counters.patch(req.params.name, req.body);
      if (req.body.value !== undefined)
        hub.audit.log(p, "counter.set", { type: "counter", id: c.name }, { value: req.body.value });
      return c;
    },
  );
}
