import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Hub } from "../../hub.ts";
import { AppError, forbidden, notFound } from "../../lib/errors.ts";
import { PERMISSIONS, ROLE_PERMS } from "../../modules/auth/service.ts";
import { need, setSessionCookie } from "../guard.ts";

const RoleSchema = z.enum(["admin", "designer", "operator", "kiosk"]);

export function authRoutes(app: FastifyInstance, hub: Hub) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get("/setup/status", { config: { public: true }, schema: { tags: ["auth"] } }, async () => ({
    needsSetup: hub.auth.needsSetup(),
    hubName: hub.settings.get().hubName,
  }));

  r.post(
    "/setup",
    {
      config: { public: true },
      schema: {
        tags: ["auth"],
        body: z.object({
          username: z.string().min(2).max(64),
          password: z.string().min(1).max(512),
          displayName: z.string().max(100).default(""),
          hubName: z.string().min(1).max(100).default("Tagwerk"),
          locale: z.enum(["de", "en"]).default("de"),
          timeZone: z.string().min(1).max(64).default("Europe/Berlin"),
        }),
      },
    },
    async (req, reply) => {
      if (!hub.auth.needsSetup()) throw new AppError(409, "setup_done", "Einrichtung bereits abgeschlossen");
      const b = req.body;
      try {
        new Intl.DateTimeFormat("en", { timeZone: b.timeZone });
      } catch {
        throw new AppError(400, "validation_failed", "Unbekannte Zeitzone", {
          errors: [{ path: "timeZone", code: "invalid", message: "Unbekannte Zeitzone" }],
        });
      }
      const user = await hub.auth.createUser({
        username: b.username,
        password: b.password,
        displayName: b.displayName,
        role: "admin",
        locale: b.locale,
      });
      hub.settings.set({ hubName: b.hubName, locale: b.locale, timeZone: b.timeZone });
      hub.audit.log({ kind: "system", id: null }, "setup", { type: "user", id: user.id }, {}, req.ip);
      const { token } = await hub.auth.login(b.username, b.password, {
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      setSessionCookie(reply, req, token);
      return reply.code(201).send({ user, permissions: ROLE_PERMS.admin });
    },
  );

  // sign-in methods for the login page (spec 12, D-174)
  r.get("/auth/methods", { config: { public: true }, schema: { tags: ["auth"] } }, async () => ({
    password: true,
    oidc: hub.oidc.enabled ? { name: hub.oidc.name } : null,
  }));

  const OIDC_COOKIE = "tw_oidc";
  const callbackUrl = (req: { protocol: string; host: string }) =>
    `${hub.config.publicUrl?.replace(/\/$/, "") ?? `${req.protocol}://${req.host}`}/api/v1/auth/oidc/callback`;

  r.get("/auth/oidc/login", { config: { public: true }, schema: { tags: ["auth"] } }, async (req, reply) => {
    const { url, state } = await hub.oidc.start(callbackUrl(req));
    reply.setCookie(OIDC_COOKIE, state, { path: "/api/v1/auth/oidc", httpOnly: true, sameSite: "lax", secure: req.protocol === "https", maxAge: 600 });
    return reply.redirect(url, 302);
  });

  r.get("/auth/oidc/callback", { config: { public: true }, schema: { tags: ["auth"] } }, async (req, reply) => {
    reply.clearCookie(OIDC_COOKIE, { path: "/api/v1/auth/oidc" });
    try {
      const id = await hub.oidc.finish(new URL(req.url, callbackUrl(req)), req.cookies[OIDC_COOKIE]);
      const user = hub.auth.oidcSignIn({ ...id, defaultRole: hub.config.oidcDefaultRole ?? null });
      setSessionCookie(reply, req, hub.auth.startSession(user.id, { ip: req.ip, userAgent: req.headers["user-agent"] }));
      hub.audit.log({ kind: "user", id: user.id }, "login", { type: "user", id: user.id }, { method: "oidc", role: user.role }, req.ip);
      return reply.redirect("/", 302);
    } catch (e) {
      const code = e instanceof AppError ? e.code : "oidc_failed";
      req.log.warn({ err: e }, "oidc sign-in failed");
      hub.audit.log({ kind: "system", id: null }, "login.failed", {}, { method: "oidc", code }, req.ip);
      return reply.redirect(`/login?error=${encodeURIComponent(code)}`, 302);
    }
  });

  r.post(
    "/auth/login",
    {
      config: { public: true },
      schema: {
        tags: ["auth"],
        body: z.object({ username: z.string().max(64), password: z.string().max(512) }),
      },
    },
    async (req, reply) => {
      hub.auth.checkIpRate(req.ip);
      const { token, user } = await hub.auth.login(req.body.username, req.body.password, {
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      setSessionCookie(reply, req, token);
      hub.audit.log({ kind: "user", id: user.id }, "login", { type: "user", id: user.id }, {}, req.ip);
      return { user, permissions: ROLE_PERMS[user.role] };
    },
  );

  r.post("/auth/logout", { schema: { tags: ["auth"] } }, async (req, reply) => {
    const p = need(req);
    if (p.kind === "user") hub.auth.logout(p.sessionHash);
    setSessionCookie(reply, req, null);
    return reply.code(204).send();
  });

  r.get("/auth/me", { schema: { tags: ["auth"] } }, async (req) => {
    const p = need(req);
    if (p.kind === "user")
      return { kind: "user", user: p.user, permissions: [...p.perms], hubName: hub.settings.get().hubName };
    return {
      kind: "api_key",
      apiKey: { id: p.id, name: p.name },
      permissions: [...p.perms],
      hubName: hub.settings.get().hubName,
    };
  });

  r.put(
    "/auth/me/password",
    {
      schema: {
        tags: ["auth"],
        body: z.object({ currentPassword: z.string().max(512), newPassword: z.string().max(512) }),
      },
    },
    async (req, reply) => {
      const p = need(req);
      if (p.kind !== "user") throw forbidden();
      await hub.auth.changePassword(p.id, req.body.currentPassword, req.body.newPassword);
      hub.audit.log(p, "password.change", { type: "user", id: p.id }, {}, req.ip);
      return reply.code(204).send();
    },
  );

  r.put(
    "/auth/me/default-printer",
    { schema: { tags: ["auth"], body: z.object({ printerId: z.string().nullable() }) } },
    async (req) => {
      const p = need(req);
      if (p.kind !== "user") throw forbidden();
      if (req.body.printerId && !hub.printers.find(req.body.printerId)) throw notFound("Drucker");
      hub.auth.setDefaultPrinter(p.id, req.body.printerId);
      return { ok: true };
    },
  );

  // users (admin)
  r.get(
    "/users",
    { schema: { tags: ["admin"], querystring: z.object({ includeDisabled: z.enum(["true", "false"]).optional() }) } },
    async (req) => {
      need(req, "admin");
      return { items: hub.auth.listUsers(req.query.includeDisabled === "true"), nextCursor: null };
    },
  );
  r.patch(
    "/users/:id",
    {
      schema: {
        tags: ["admin"],
        params: z.object({ id: z.string() }),
        body: z.object({
          displayName: z.string().max(100).optional(),
          role: RoleSchema.optional(),
          locale: z.enum(["de", "en"]).optional(),
          disabled: z.boolean().optional(),
          password: z.string().max(512).optional(),
        }),
      },
    },
    async (req) => {
      const p = need(req, "admin");
      const u = await hub.auth.updateUser(req.params.id, req.body, p.id);
      const { password, ...logged } = req.body;
      hub.audit.log(p, "user.update", { type: "user", id: u.id }, { ...logged, ...(password !== undefined ? { passwordReset: true } : {}) }, req.ip);
      return u;
    },
  );
  r.post(
    "/users",
    {
      schema: {
        tags: ["admin"],
        body: z.object({
          username: z.string().min(2).max(64),
          password: z.string().max(512),
          displayName: z.string().max(100).default(""),
          role: RoleSchema,
          locale: z.enum(["de", "en"]).optional(),
        }),
      },
    },
    async (req, reply) => {
      const p = need(req, "admin");
      const u = await hub.auth.createUser(req.body);
      hub.audit.log(p, "user.create", { type: "user", id: u.id }, { role: u.role }, req.ip);
      return reply.code(201).send(u);
    },
  );

  // api keys (admin) – token only in the create response
  r.post(
    "/api-keys",
    {
      schema: {
        tags: ["admin"],
        body: z.object({
          name: z.string().min(1).max(100),
          scopes: z.array(z.enum(PERMISSIONS)).min(1),
          printerIds: z.array(z.string()).nullable().optional(),
          targetIds: z.array(z.string()).nullable().optional(),
          expiresAt: z.string().optional(),
          confirmPrints: z.boolean().optional(),
        }),
      },
    },
    async (req, reply) => {
      const p = need(req, "admin");
      const res = hub.auth.createApiKey({ ...req.body, createdBy: p.id });
      hub.audit.log(
        p,
        "api_key.create",
        { type: "api_key", id: res.key.id },
        { scopes: req.body.scopes },
        req.ip,
      );
      return reply.code(201).send({ token: res.token, ...res.key });
    },
  );
}
