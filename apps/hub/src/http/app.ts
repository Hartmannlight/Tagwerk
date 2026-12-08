// Fastify app: /api/v1 (JSON, problem+json), /node (WebSocket), studio static files (spec 06, 12).
import { existsSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import websocket from "@fastify/websocket";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { ulid } from "ulid";
import { MAX_MESSAGE_BYTES } from "@tagwerk/protocol";
import type { Hub } from "../hub.ts";
import { AppError, problemBody } from "../lib/errors.ts";
import { authenticate, csrfCheck } from "./guard.ts";
import { authRoutes } from "./routes/auth.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { nodeRoutes, nodeSocket } from "./routes/nodes.ts";
import { printerRoutes } from "./routes/printers.ts";
import { integrationRoutes } from "./routes/integrations.ts";
import { systemRoutes } from "./routes/system.ts";
import { mcpRoutes } from "../modules/mcp/server.ts";
import { templateRoutes } from "./routes/templates.ts";
import multipart from "@fastify/multipart";
import { MAX_ASSET_BYTES } from "../modules/assets/service.ts";

/** Content-Security-Policy for the studio (spec 12.5): wasm needs 'wasm-unsafe-eval', workers from self/blob. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data:", // yoga-layout instantiates its embedded WASM via fetch(data:)
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export async function buildApp(hub: Hub): Promise<FastifyInstance> {
  const app = Fastify({
    // own TLS (TAGWERK_TLS_CERT/KEY); the type of the instance stays the plain-HTTP one for the route code
    ...((hub.tls ? { https: { cert: hub.tls.cert, key: hub.tls.key } } : {}) as object),
    // request logs (info) only at debug/trace
    loggerInstance: hub.log.child(
      { mod: "http" },
      {
        level:
          hub.config.logLevel === "debug" || hub.config.logLevel === "trace"
            ? hub.config.logLevel
            : hub.config.logLevel === "silent"
              ? "silent"
              : "warn",
      },
    ),
    trustProxy: hub.config.trustProxy,
    bodyLimit: 16 * 1024 * 1024,
    genReqId: () => ulid(),
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: MAX_ASSET_BYTES, files: 1, fields: 5 } });
  await app.register(websocket, { options: { maxPayload: MAX_MESSAGE_BYTES } });
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "Tagwerk Hub API", version: "1.0.0" },
      servers: [{ url: "/api/v1" }],
      components: {
        securitySchemes: {
          session: { type: "apiKey", in: "cookie", name: "tw_session" },
          bearer: { type: "http", scheme: "bearer" },
        },
      },
      security: [{ session: [] }, { bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("X-Request-Id", req.id);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "same-origin");
    return payload;
  });

  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    if (err instanceof AppError) {
      if (err.headers) for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
      return reply.code(err.status).type("application/problem+json").send(problemBody(err));
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const errors = err.validation.map((v) => ({
        path: String(v.instancePath ?? "")
          .replace(/^\//, "")
          .replaceAll("/", "."),
        code: String(v.keyword ?? "invalid"),
        message: v.message ?? "ungültig",
      }));
      const e = new AppError(400, "validation_failed", errors[0]?.message ?? "Ungültige Anfrage", { errors });
      return reply.code(400).type("application/problem+json").send(problemBody(e));
    }
    const fe = err as FastifyError;
    if (fe.statusCode && fe.statusCode < 500) {
      const e = new AppError(
        fe.statusCode,
        fe.code === "FST_ERR_CTP_BODY_TOO_LARGE" ? "payload_too_large" : "bad_request",
        fe.message,
      );
      return reply.code(fe.statusCode).type("application/problem+json").send(problemBody(e));
    }
    req.log.error({ err }, "unhandled error");
    return reply
      .code(500)
      .type("application/problem+json")
      .send(problemBody(new AppError(500, "internal", "Interner Fehler")));
  });

  // WebSocket for nodes at the root
  await app.register(async (scope) => nodeSocket(scope, hub));

  await app.register(
    async (api) => {
      api.addHook("onRequest", async (req) => {
        const isPublic = !!req.routeOptions.config?.public;
        authenticate(hub, req, isPublic);
        if (!isPublic || req.principal) csrfCheck(req);
      });
      authRoutes(api, hub);
      jobRoutes(api, hub);
      templateRoutes(api, hub);
      printerRoutes(api, hub);
      nodeRoutes(api, hub);
      systemRoutes(api, hub);
      integrationRoutes(api, hub);
      api.get("/openapi.json", { config: { public: true }, schema: { hide: true } }, async () =>
        app.swagger(),
      );
    },
    { prefix: "/api/v1" },
  );

  // MCP server (spec 11.1) at the root, next to /api/v1
  await app.register(async (scope) => mcpRoutes(scope, hub));

  // Studio (SPA) – static files + fallback to index.html
  const studioDir = hub.config.studioDir;
  if (studioDir && existsSync(join(studioDir, "index.html"))) {
    await app.register(fastifyStatic, {
      root: studioDir,
      wildcard: false,
      setHeaders: (res, path) => {
        res.header("Content-Security-Policy", CSP);
        res.header(
          "Cache-Control",
          /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache",
        );
      },
    });
    app.get("/*", async (req, reply) => {
      const url = req.url.split("?")[0]!;
      if (url.startsWith("/api/") || url === "/node" || url === "/mcp") return reply.code(404).send();
      // existing files are served by @fastify/static's own routes; everything else is the SPA
      return reply
        .header("Content-Security-Policy", CSP)
        .header("Cache-Control", "no-cache")
        .sendFile("index.html");
    });
  }

  app.setNotFoundHandler((req, reply) => {
    reply
      .code(404)
      .type("application/problem+json")
      .send(
        problemBody(new AppError(404, "not_found", `${req.method} ${req.url.split("?")[0]} nicht gefunden`)),
      );
  });

  return app as unknown as FastifyInstance;
}
