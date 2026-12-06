import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { parseDocument, validateData, validateDocument } from "@tagwerk/label-format";
import type { Hub } from "../../hub.ts";
import { AppError } from "../../lib/errors.ts";
import {
  JobListQuerySchema,
  PrintBodySchema,
  ReleaseBodySchema,
  RenderBodySchema,
  ReprintBodySchema,
} from "../../modules/jobs/schemas.ts";
import { need } from "../guard.ts";

export function jobRoutes(app: FastifyInstance, hub: Hub) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post("/print", { schema: { tags: ["print"], body: PrintBodySchema } }, async (req, reply) => {
    const p = need(req, "print");
    const body = { ...req.body, source: p.kind === "user" ? req.body.source : undefined };
    if (body.dryRun) {
      const res = await hub.jobs.renderOnly({ ...body, records: body.records?.slice(0, 100) }, p);
      return {
        dryRun: true,
        diagnostics: res.diagnostics,
        resolvedSize: res.resolvedSize,
        labels: res.labels.map((l) => ({
          png: Buffer.from(l.png).toString("base64"),
          widthDots: l.widthDots,
          heightDots: l.heightDots,
        })),
      };
    }
    const key = req.headers["idempotency-key"];
    const { job, created } = hub.jobs.create(body, p, {
      idempotencyKey: typeof key === "string" ? key : undefined,
    });
    return reply.code(created ? 201 : 200).send(hub.jobs.dto(job));
  });

  // ZPL preview via self-hosted labelize (spec 4.10, D-141)
  r.post(
    "/render/zpl",
    {
      schema: {
        tags: ["print"],
        body: z.object({
          zpl: z.string().min(1).max(1_000_000),
          printer: z.string().optional(),
          widthMm: z.number().positive().max(1000).optional(),
          heightMm: z.number().positive().max(2000).optional(),
          dpi: z.number().int().min(100).max(700).optional(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "render");
      const b = req.body;
      const printer = b.printer ? hub.jobs.resolvePrinter(p, b.printer) : undefined;
      const dto = printer ? hub.printers.dto(printer) : undefined;
      const prof = dto?.loadedRoll?.profile;
      const res = await hub.zplPreview.render({
        zpl: b.zpl,
        widthMm: b.widthMm ?? prof?.widthMm ?? 50,
        heightMm: b.heightMm ?? prof?.lengthMm ?? 30,
        dpi: b.dpi ?? dto?.capabilities.dpi ?? 203,
      });
      return {
        labels: res.labels.map((l) => ({ png: Buffer.from(l.png).toString("base64") })),
        truncated: res.truncated,
      };
    },
  );

  r.post(
    "/render",
    {
      schema: {
        tags: ["print"],
        body: RenderBodySchema,
        querystring: z.object({ format: z.enum(["json", "png"]).optional() }),
      },
    },
    async (req, reply) => {
      const p = need(req, "render");
      const res = await hub.jobs.renderOnly(req.body, p);
      if (req.query.format === "png") {
        const first = res.labels[0];
        if (!first) throw new AppError(422, "no_labels", "Keine Etiketten");
        return reply
          .type("image/png")
          .header("X-Tagwerk-Diagnostics", String(res.diagnostics.length))
          .send(Buffer.from(first.png));
      }
      return {
        labels: res.labels.map((l) => ({
          index: l.index,
          png: Buffer.from(l.png).toString("base64"),
          widthDots: l.widthDots,
          heightDots: l.heightDots,
        })),
        diagnostics: res.diagnostics,
        resolvedSize: res.resolvedSize,
        dpi: res.dpi,
        engineVersion: res.engineVersion,
      };
    },
  );

  r.post(
    "/validate",
    {
      schema: {
        tags: ["print"],
        body: z.object({
          document: z.unknown().optional(),
          template: z.string().optional(),
          data: z.record(z.string(), z.unknown()).optional(),
        }),
      },
    },
    async (req) => {
      need(req, "render");
      let doc: unknown = req.body.document;
      if (req.body.template) doc = hub.templates.resolveRef(req.body.template).document;
      const diagnostics = validateDocument(doc);
      const parsed = parseDocument(doc);
      if (parsed.ok && req.body.data) diagnostics.push(...validateData(parsed.doc, req.body.data));
      return { diagnostics };
    },
  );

  r.get("/jobs", { schema: { tags: ["jobs"], querystring: JobListQuerySchema } }, async (req) => {
    const p = need(req);
    return hub.jobs.list(p, req.query);
  });

  r.get("/jobs/:id", { schema: { tags: ["jobs"], params: z.object({ id: z.string() }) } }, async (req) => {
    const p = need(req);
    const j = hub.jobs.requireVisible(p, req.params.id);
    const m = hub.jobs.manifest(j);
    return {
      ...hub.jobs.dto(j),
      attempts: hub.jobs.attempts(j.id),
      document: j.document,
      records: j.records,
      labels: m
        ? m.labels.map((l) => ({
            index: l.index,
            recordIndex: l.recordIndex,
            copyIndex: l.copyIndex,
            widthDots: l.widthDots,
            heightDots: l.heightDots,
            url: `/api/v1/jobs/${j.id}/labels/${l.index}.png`,
          }))
        : [],
      dpi: m?.dpi ?? null,
    };
  });

  r.get(
    "/jobs/:id/labels/:file",
    {
      schema: { tags: ["jobs"], params: z.object({ id: z.string(), file: z.string().regex(/^\d+\.png$/) }) },
    },
    async (req, reply) => {
      const p = need(req);
      const j = hub.jobs.requireVisible(p, req.params.id);
      const png = hub.jobs.labelPng(j, Number.parseInt(req.params.file, 10));
      return reply
        .type("image/png")
        .header("Cache-Control", "private, max-age=31536000, immutable")
        .send(png);
    },
  );

  r.post(
    "/jobs/:id/release",
    { schema: { tags: ["jobs"], params: z.object({ id: z.string() }), body: ReleaseBodySchema } },
    async (req) => {
      const p = need(req, "print");
      return hub.jobs.dto(hub.jobs.release(p, req.params.id, req.body.policy));
    },
  );
  r.post(
    "/jobs/:id/cancel",
    { schema: { tags: ["jobs"], params: z.object({ id: z.string() }) } },
    async (req) => {
      const p = need(req);
      return hub.jobs.dto(hub.jobs.cancel(p, req.params.id));
    },
  );
  r.post(
    "/jobs/:id/retry",
    { schema: { tags: ["jobs"], params: z.object({ id: z.string() }) } },
    async (req) => {
      const p = need(req, "print");
      return hub.jobs.dto(hub.jobs.retry(p, req.params.id));
    },
  );
  r.post(
    "/jobs/:id/reprint",
    { schema: { tags: ["jobs"], params: z.object({ id: z.string() }), body: ReprintBodySchema } },
    async (req, reply) => {
      const p = need(req, "print");
      return reply.code(201).send(hub.jobs.dto(hub.jobs.reprint(p, req.params.id, req.body)));
    },
  );
}
