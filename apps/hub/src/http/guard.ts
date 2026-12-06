// Authentication + CSRF (spec 6.1, 12.2): session cookie `tw_session` or `Authorization: Bearer tw_…`.
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Hub } from "../hub.ts";
import { AppError, unauthorized } from "../lib/errors.ts";
import { requirePerm, type Perm, type Principal } from "../modules/auth/service.ts";

export const SESSION_COOKIE = "tw_session";

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
    viaCookie?: boolean;
  }
  interface FastifyContextConfig {
    public?: boolean;
  }
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

export function authenticate(hub: Hub, req: FastifyRequest, isPublic = false): void {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    const p = hub.auth.apiKeyPrincipal(token);
    if (!p) {
      if (isPublic) return;
      throw new AppError(401, "invalid_token", "API-Key ungültig");
    }
    req.principal = p;
    req.viaCookie = false;
    return;
  }
  const cookie = req.cookies?.[SESSION_COOKIE];
  if (cookie) {
    const p = hub.auth.sessionPrincipal(cookie);
    if (p) {
      req.principal = p;
      req.viaCookie = true;
    }
  }
}

export function csrfCheck(req: FastifyRequest) {
  if (req.viaCookie && !SAFE.has(req.method) && req.headers["x-tagwerk-csrf"] !== "1") {
    throw new AppError(403, "csrf_required", "Header X-Tagwerk-CSRF fehlt");
  }
}

export function need(req: FastifyRequest, perm?: Perm): Principal {
  if (!req.principal) throw unauthorized();
  return perm ? requirePerm(req.principal, perm) : req.principal;
}

export function setSessionCookie(reply: FastifyReply, req: FastifyRequest, token: string | null) {
  const secure = req.protocol === "https";
  if (token === null) {
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return;
  }
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure,
    maxAge: 30 * 86400,
  });
}
