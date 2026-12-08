import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { QUICK_FORMATS } from "@tagwerk/label-format";
import type { Hub } from "../../hub.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { fieldsJsonSchema, sampleData } from "@tagwerk/label-format";
import type { TemplateRow } from "../../modules/templates/service.ts";
import { need } from "../guard.ts";

function meta(t: TemplateRow) {
  const qf = QUICK_FORMATS.find((q) => q.id === t.id);
  return { ...t, ...(qf ? { icon: qf.icon, primaryField: qf.primaryField, nameI18n: qf.name } : {}) };
}

export function templateRoutes(app: FastifyInstance, hub: Hub) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const Id = z.object({ id: z.string() });

  r.get(
    "/templates",
    {
      schema: {
        tags: ["templates"],
        querystring: z.object({
          q: z.string().optional(),
          tag: z.string().optional(),
          kind: z.enum(["template", "component", "quickformat"]).optional(),
          favorite: z.coerce.boolean().optional(),
          archived: z.coerce.boolean().optional(),
          sort: z.enum(["name", "updated", "used"]).optional(),
          withDocument: z.coerce.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "templates:read");
      let rows = hub.templates.list(req.query);
      // D-172: a kiosk user sees only the templates released for the kiosk
      if (p.kind === "user" && p.user.role === "kiosk") {
        const ids = hub.settings.get().kioskTemplateIds;
        rows = rows.filter((t) => (ids.length ? ids.includes(t.id) : t.kind === "quickformat"));
      }
      const items = rows.map((t) => ({
        ...meta(t),
        ...(req.query.withDocument
          ? { document: hub.templates.version(t.id, t.currentVersion)?.document }
          : {}),
      }));
      return { items, nextCursor: null };
    },
  );

  // API keys that used the template recently: shown in the studio's contract warning before saving
  r.get("/templates/:id/clients", { schema: { tags: ["templates"], params: Id } }, async (req) => {
    need(req, "templates:write");
    const t = hub.templates.get(req.params.id);
    if (!t) throw notFound("Vorlage");
    return { items: hub.templates.clients(t.id), days: 90 };
  });
  r.get("/templates/:id", { schema: { tags: ["templates"], params: Id } }, async (req) => {
    need(req, "templates:read");
    const t = hub.templates.get(req.params.id);
    if (!t) throw notFound("Vorlage");
    const v = hub.templates.version(t.id, t.currentVersion)!;
    return { ...meta(t), version: v.version, document: v.document, contractHash: v.contractHash };
  });

  r.get("/templates/:id/versions", { schema: { tags: ["templates"], params: Id } }, async (req) => {
    need(req, "templates:read");
    if (!hub.templates.get(req.params.id)) throw notFound("Vorlage");
    return { items: hub.templates.versions(req.params.id), nextCursor: null };
  });

  r.get(
    "/templates/:id/versions/:v",
    { schema: { tags: ["templates"], params: z.object({ id: z.string(), v: z.coerce.number().int() }) } },
    async (req) => {
      need(req, "templates:read");
      const v = hub.templates.version(req.params.id, req.params.v);
      if (!v) throw notFound("Version");
      return v;
    },
  );

  r.get(
    "/templates/:id/fields",
    { schema: { tags: ["templates"], params: Id, querystring: z.object({ format: z.enum(["json", "jsonschema"]).optional() }) } },
    async (req) => {
    need(req, "templates:read");
    const { document } = hub.templates.resolveRef(req.params.id);
    if (req.query.format === "jsonschema") return fieldsJsonSchema(document.fields);
    return { fields: document.fields };
  });

  r.get("/templates/:id/thumbnail.png", { schema: { tags: ["templates"], params: Id } }, async (req, reply) => {
    const p = need(req, "templates:read");
    const t = hub.templates.get(req.params.id);
    if (!t) throw notFound("Vorlage");
    let blob = t.thumbnailBlob && hub.blobs.has(t.thumbnailBlob) ? t.thumbnailBlob : null;
    if (!blob) {
      const doc = hub.templates.version(t.id, t.currentVersion)!.document;
      const res = await hub.jobs.renderOnly({ template: `${t.id}@${t.currentVersion}`, data: sampleData(doc), dpi: 203 }, p);
      const first = res.labels[0];
      if (!first) throw notFound("Vorschaubild");
      blob = hub.blobs.put(first.png);
      hub.templates.setThumbnail(t.id, blob);
    }
    return reply
      .type("image/png")
      .header("Cache-Control", "private, max-age=60")
      .header("ETag", `"${blob.slice(7, 23)}"`)
      .send(await hub.blobs.get(blob));
  });

  r.post(
    "/templates/:id/duplicate",
    { schema: { tags: ["templates"], params: Id, body: z.object({ name: z.string().min(1).max(200).optional() }).optional() } },
    async (req, reply) => {
      const p = need(req, "templates:write");
      const t = hub.templates.duplicate(req.params.id, p.kind === "user" ? p.id : null, req.body?.name);
      hub.audit.log(p, "template.create", { type: "template", id: t.id }, { duplicateOf: req.params.id });
      return reply.code(201).send(meta(t));
    },
  );

  // export / import (TPL-06)
  r.get("/templates/export/:id", { schema: { tags: ["templates"], params: Id } }, async (req, reply) => {
    need(req, "templates:read");
    const file = await hub.transfer.export(req.params.id);
    return reply
      .header("Content-Disposition", `attachment; filename="${file.template.id}.tagwerk.json"`)
      .send(file);
  });
  r.post("/templates/import", { schema: { tags: ["templates"], body: z.unknown() } }, async (req, reply) => {
    const p = need(req, "templates:write");
    const t = hub.transfer.import(req.body, p.kind === "user" ? p.id : null);
    hub.audit.log(p, "template.create", { type: "template", id: t.id }, { import: true });
    return reply.code(201).send(meta(t));
  });

  // drafts (designer autosave, DES-05) – per user
  const DraftId = z.object({ id: z.string().regex(/^(new|[a-z0-9][a-z0-9-]{0,63})$/) });
  const draftUser = (req: Parameters<typeof need>[0]) => {
    const p = need(req, "templates:write");
    if (p.kind !== "user") throw new AppError(403, "forbidden", "Entwürfe nur für angemeldete Benutzer");
    return p.id;
  };
  r.get("/drafts/:id", { schema: { tags: ["templates"], params: DraftId } }, async (req) => {
    const d = hub.drafts.get(draftUser(req), req.params.id);
    if (!d) throw notFound("Entwurf");
    return d;
  });
  r.put(
    "/drafts/:id",
    {
      schema: {
        tags: ["templates"],
        params: DraftId,
        body: z.object({ document: z.unknown(), baseVersion: z.number().int().nullable().optional() }),
      },
    },
    async (req) => hub.drafts.put(draftUser(req), req.params.id, req.body),
  );
  r.delete("/drafts/:id", { schema: { tags: ["templates"], params: DraftId } }, async (req, reply) => {
    hub.drafts.delete(draftUser(req), req.params.id);
    return reply.code(204).send();
  });

  r.post(
    "/templates",
    {
      schema: {
        tags: ["templates"],
        body: z.object({
          id: z.string().optional(),
          name: z.string().min(1).max(200),
          description: z.string().max(2000).optional(),
          tags: z.array(z.string().max(50)).max(50).optional(),
          document: z.unknown(),
          recommendedMediaProfileIds: z.array(z.string()).optional(),
          changeNote: z.string().max(500).optional(),
          kind: z.enum(["template", "component"]).optional(),
        }),
      },
    },
    async (req, reply) => {
      const p = need(req, "templates:write");
      const t = hub.templates.create(req.body, p.kind === "user" ? p.id : null);
      hub.audit.log(p, "template.create", { type: "template", id: t.id });
      return reply.code(201).send(meta(t));
    },
  );

  r.put(
    "/templates/:id",
    {
      schema: {
        tags: ["templates"],
        params: Id,
        body: z.object({
          document: z.unknown(),
          changeNote: z.string().max(500).optional(),
          expectedVersion: z.number().int(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "templates:write");
      const res = hub.templates.update(req.params.id, req.body, p.kind === "user" ? p.id : null);
      return { ...res, template: meta(res.template) };
    },
  );

  r.patch(
    "/templates/:id",
    {
      schema: {
        tags: ["templates"],
        params: Id,
        body: z.object({
          name: z.string().min(1).max(200).optional(),
          description: z.string().max(2000).nullable().optional(),
          tags: z.array(z.string().max(50)).optional(),
          favorite: z.boolean().optional(),
          archived: z.boolean().optional(),
          recommendedMediaProfileIds: z.array(z.string()).optional(),
        }),
      },
    },
    async (req) => {
      need(req, "templates:write");
      return meta(hub.templates.patch(req.params.id, req.body));
    },
  );

  r.delete("/templates/:id", { schema: { tags: ["templates"], params: Id } }, async (req, reply) => {
    const p = need(req, "templates:write");
    hub.templates.remove(req.params.id);
    hub.audit.log(p, "template.delete", { type: "template", id: req.params.id });
    return reply.code(204).send();
  });

  // assets & fonts
  const AssetId = z.object({ id: z.string().regex(/^sha256:[0-9a-f]{64}$/) });
  r.get("/assets/:id", { schema: { tags: ["assets"], params: AssetId } }, async (req, reply) => {
    need(req, "templates:read");
    const a = hub.assets.get(req.params.id);
    if (!a || !hub.blobs.has(a.id)) throw notFound("Asset");
    return reply
      .type(a.mime)
      .header("Cache-Control", "private, max-age=31536000, immutable")
      .send(await hub.blobs.get(a.id));
  });
  r.post("/assets", { schema: { tags: ["assets"] } }, async (req, reply) => {
    const p = need(req, "templates:write");
    const part = await req.file();
    if (!part) throw new AppError(400, "validation_failed", "Datei fehlt (multipart, Feld „file“)");
    const bytes = await part.toBuffer().catch((e: Error & { code?: string }) => {
      if (e.code === "FST_REQ_FILE_TOO_LARGE") throw new AppError(413, "payload_too_large", "Datei zu groß (max. 20 MB)");
      throw e;
    });
    const license = part.fields.licenseNote;
    const licenseNote = license && "value" in license ? String(license.value).slice(0, 500) : undefined;
    const res = hub.assets.upload(new Uint8Array(bytes), p.kind === "user" ? p.id : null, { licenseNote });
    if (res.kind === "font") hub.audit.log(p, "font.upload", { type: "asset", id: res.assetId }, { family: res.font?.[0]?.family });
    return reply.code(201).send(res);
  });
  r.get("/fonts", { schema: { tags: ["assets"] } }, async (req) => {
    need(req, "templates:read");
    return { items: hub.assets.fonts() };
  });
}
