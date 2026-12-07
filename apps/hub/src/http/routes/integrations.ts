// Integration admin (spec 6.3 "Verwaltung", 6.5): targets, webhooks, API key management.
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Hub } from "../../hub.ts";
import { PERMISSIONS } from "../../modules/auth/service.ts";
import { WEBHOOK_EVENTS } from "../../modules/webhooks/service.ts";
import { need } from "../guard.ts";

const Id = z.object({ id: z.string() });

const TargetBody = z.object({
  slug: z.string().min(1).max(63),
  name: z.string().min(1).max(100),
  description: z.string().max(500).nullable().optional(),
  mediaProfileId: z.string().nullable().optional(),
  printerIds: z.array(z.string()).min(1).max(20),
});

const WebhookBody = z.object({
  name: z.string().min(1).max(100),
  url: z.string().min(1).max(2000),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
  enabled: z.boolean().optional(),
});

export function integrationRoutes(app: FastifyInstance, hub: Hub) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  // ------------------------------------------------------------------------------ targets
  // reading targets is allowed for everyone who may print (foreign software discovers its target names)
  r.get("/targets", { schema: { tags: ["targets"] } }, async (req) => {
    need(req, "print");
    return { items: hub.targets.list().map((t) => hub.targets.dto(t)), nextCursor: null };
  });
  r.get("/targets/:id", { schema: { tags: ["targets"], params: Id } }, async (req) => {
    need(req, "print");
    return hub.targets.dto(hub.targets.require(req.params.id));
  });
  r.post("/targets", { schema: { tags: ["targets"], body: TargetBody } }, async (req, reply) => {
    const p = need(req, "admin");
    const t = hub.targets.create(req.body);
    hub.audit.log(p, "target.create", { type: "target", id: t.id }, { slug: t.slug }, req.ip);
    return reply.code(201).send(hub.targets.dto(t));
  });
  r.patch("/targets/:id", { schema: { tags: ["targets"], params: Id, body: TargetBody.partial() } }, async (req) => {
    const p = need(req, "admin");
    const t = hub.targets.update(req.params.id, req.body);
    hub.audit.log(p, "target.update", { type: "target", id: t.id }, req.body, req.ip);
    return hub.targets.dto(t);
  });
  r.delete("/targets/:id", { schema: { tags: ["targets"], params: Id } }, async (req, reply) => {
    const p = need(req, "admin");
    const t = hub.targets.require(req.params.id);
    hub.targets.remove(t.id);
    hub.audit.log(p, "target.delete", { type: "target", id: t.id }, { slug: t.slug }, req.ip);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------------------ webhooks
  r.get("/webhooks", { schema: { tags: ["webhooks"] } }, async (req) => {
    need(req, "admin");
    return { items: hub.webhooks.list().map((w) => hub.webhooks.dto(w)), nextCursor: null };
  });
  r.get("/webhooks/:id", { schema: { tags: ["webhooks"], params: Id } }, async (req) => {
    need(req, "admin");
    return hub.webhooks.dto(hub.webhooks.require(req.params.id));
  });
  r.post("/webhooks", { schema: { tags: ["webhooks"], body: WebhookBody } }, async (req, reply) => {
    const p = need(req, "admin");
    const { webhook, secret } = hub.webhooks.create(req.body, p.kind === "user" ? p.id : null);
    hub.audit.log(p, "webhook.create", { type: "webhook", id: webhook.id }, { url: webhook.url, events: webhook.events }, req.ip);
    // the secret is shown only once
    return reply.code(201).send({ ...hub.webhooks.dto(webhook), secret });
  });
  r.patch("/webhooks/:id", { schema: { tags: ["webhooks"], params: Id, body: WebhookBody.partial() } }, async (req) => {
    const p = need(req, "admin");
    const w = hub.webhooks.update(req.params.id, req.body);
    hub.audit.log(p, "webhook.update", { type: "webhook", id: w.id }, req.body, req.ip);
    return hub.webhooks.dto(w);
  });
  r.delete("/webhooks/:id", { schema: { tags: ["webhooks"], params: Id } }, async (req, reply) => {
    const p = need(req, "admin");
    hub.webhooks.remove(req.params.id);
    hub.audit.log(p, "webhook.delete", { type: "webhook", id: req.params.id }, {}, req.ip);
    return reply.code(204).send();
  });
  r.post("/webhooks/:id/test", { schema: { tags: ["webhooks"], params: Id } }, async (req) => {
    need(req, "admin");
    return hub.webhooks.test(req.params.id);
  });
  r.post("/webhooks/:id/rotate-secret", { schema: { tags: ["webhooks"], params: Id } }, async (req) => {
    const p = need(req, "admin");
    const secret = hub.webhooks.rotateSecret(req.params.id);
    hub.audit.log(p, "webhook.rotate_secret", { type: "webhook", id: req.params.id }, {}, req.ip);
    return { secret };
  });
  r.get(
    "/webhooks/:id/deliveries",
    { schema: { tags: ["webhooks"], params: Id, querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }) } },
    async (req) => {
      need(req, "admin");
      return { items: hub.webhooks.deliveries(req.params.id, req.query.limit).map((d) => hub.webhooks.deliveryDto(d)), nextCursor: null };
    },
  );
  r.post(
    "/webhooks/:id/deliveries/:deliveryId/redeliver",
    { schema: { tags: ["webhooks"], params: z.object({ id: z.string(), deliveryId: z.string() }) } },
    async (req) => {
      const p = need(req, "admin");
      const d = hub.webhooks.redeliver(req.params.id, req.params.deliveryId);
      hub.audit.log(p, "webhook.redeliver", { type: "webhook", id: req.params.id }, { deliveryId: d.id }, req.ip);
      return d;
    },
  );

  // ------------------------------------------------------------------------------ api keys (create lives in auth routes)
  r.get("/api-keys", { schema: { tags: ["admin"] } }, async (req) => {
    need(req, "admin");
    return { items: hub.auth.listApiKeys(), nextCursor: null };
  });
  r.patch(
    "/api-keys/:id",
    {
      schema: {
        tags: ["admin"],
        params: Id,
        body: z.object({
          name: z.string().min(1).max(100).optional(),
          scopes: z.array(z.enum(PERMISSIONS)).min(1).optional(),
          printerIds: z.array(z.string()).nullable().optional(),
          targetIds: z.array(z.string()).nullable().optional(),
          confirmPrints: z.boolean().optional(),
          expiresAt: z.string().nullable().optional(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "admin");
      const k = hub.auth.updateApiKey(req.params.id, req.body);
      hub.audit.log(p, "api_key.update", { type: "api_key", id: k.id }, req.body, req.ip);
      return k;
    },
  );
  r.delete("/api-keys/:id", { schema: { tags: ["admin"], params: Id } }, async (req) => {
    const p = need(req, "admin");
    const k = hub.auth.revokeApiKey(req.params.id);
    hub.audit.log(p, "api_key.revoke", { type: "api_key", id: k.id }, {}, req.ip);
    return k;
  });
}
