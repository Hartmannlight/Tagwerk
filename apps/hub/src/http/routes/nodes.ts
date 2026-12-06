import { HUB_VERSION } from "../../modules/nodes/gateway.ts";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { SUBPROTOCOL } from "@tagwerk/protocol";
import type { Hub } from "../../hub.ts";
import { need } from "../guard.ts";

export function nodeRoutes(app: FastifyInstance, hub: Hub) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get("/nodes", { schema: { tags: ["nodes"] } }, async (req) => {
    need(req, "admin");
    return {
      items: hub.nodes.list().map(({ credentialHash: _c, ...n }) => ({
        ...n,
        online: hub.gateway.isOnline(n.id),
        printers: hub.printers.list().filter((p) => p.nodeId === n.id).length,
      })),
      nextCursor: null,
      // NOD-02 / spec 13.5: the Studio marks nodes with another version as outdated
      hubVersion: HUB_VERSION,
    };
  });

  r.post("/nodes/pairing-tokens", { schema: { tags: ["nodes"] } }, async (req, reply) => {
    const p = need(req, "admin");
    const base = hub.config.publicUrl ?? `${req.protocol}://${req.host}`;
    const res = hub.nodes.createPairingToken(
      p.id,
      base,
      hub.tls?.selfSigned ? hub.tls.fingerprint : undefined,
    );
    hub.audit.log(p, "node.pairing_token", {}, {});
    return reply.code(201).send(res);
  });

  r.post(
    "/nodes/pair",
    {
      config: { public: true },
      schema: {
        tags: ["nodes"],
        body: z.object({
          pairingToken: z.string().max(100),
          name: z.string().min(1).max(100),
          platform: z.string().max(100).optional(),
          version: z.string().max(50).optional(),
        }),
      },
    },
    async (req, reply) => {
      hub.auth.checkIpRate(req.ip);
      const res = hub.nodes.pair(req.body, req.ip);
      hub.audit.log(
        { kind: "node", id: res.nodeId },
        "node.paired",
        { type: "node", id: res.nodeId },
        { name: req.body.name },
        req.ip,
      );
      return reply.code(201).send(res);
    },
  );

  r.patch(
    "/nodes/:id",
    {
      schema: {
        tags: ["nodes"],
        params: z.object({ id: z.string() }),
        body: z.object({ name: z.string().min(1).max(100).optional(), disabled: z.boolean().optional() }),
      },
    },
    async (req) => {
      const p = need(req, "admin");
      const n = hub.nodes.patch(req.params.id, req.body);
      if (req.body.disabled) hub.gateway.disconnect(n.id);
      hub.audit.log(p, "node.update", { type: "node", id: n.id }, req.body);
      const { credentialHash: _c, ...rest } = n;
      return { ...rest, online: hub.gateway.isOnline(n.id) };
    },
  );

  r.delete(
    "/nodes/:id",
    { schema: { tags: ["nodes"], params: z.object({ id: z.string() }) } },
    async (req, reply) => {
      const p = need(req, "admin");
      hub.nodes.remove(req.params.id);
      hub.gateway.disconnect(req.params.id);
      hub.audit.log(p, "node.delete", { type: "node", id: req.params.id });
      return reply.code(204).send();
    },
  );
}

/** `GET /node` WebSocket (spec 7.3): Bearer twn_…, subprotocol tagwerk.node.v1. Registered at the root (not under /api/v1). */
export function nodeSocket(app: FastifyInstance, hub: Hub) {
  app.get(
    "/node",
    {
      config: { public: true },
      websocket: true,
      preValidation: async (req, reply) => {
        const auth = req.headers.authorization;
        const node = auth?.startsWith("Bearer ") ? hub.nodes.authenticate(auth.slice(7).trim()) : null;
        if (!node) return reply.code(401).send({ code: "unauthorized", detail: "Node-Credential ungültig" });
        const protos = String(req.headers["sec-websocket-protocol"] ?? "")
          .split(",")
          .map((s) => s.trim());
        if (!protos.includes(SUBPROTOCOL))
          return reply
            .code(400)
            .send({ code: "subprotocol_required", detail: `Subprotokoll ${SUBPROTOCOL} erforderlich` });
        (req as unknown as { node: typeof node }).node = node;
      },
    },
    (socket, req) => {
      const node = (req as unknown as { node: NonNullable<ReturnType<Hub["nodes"]["authenticate"]>> }).node;
      hub.gateway.accept(socket, node, req.ip);
    },
  );
}
