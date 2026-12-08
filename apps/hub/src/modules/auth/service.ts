// Users, sessions, API keys, permissions (spec 6.1, 12.2–12.4).
import { and, eq, gt, isNull, lt } from "drizzle-orm";
import { schema, type Db } from "../../db/index.ts";
import { AppError, forbidden, unauthorized } from "../../lib/errors.ts";
import { newApiKeyToken, newSessionToken, sha256 } from "../../lib/crypto.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import { checkPasswordPolicy, hashPassword, verifyPassword } from "../../lib/passwords.ts";

export type Role = "admin" | "designer" | "operator" | "kiosk";
export const PERMISSIONS = [
  "print",
  "print:raw",
  "render",
  "templates:read",
  "templates:write",
  "jobs:manage",
  "printers:manage",
  "rolls:change",
  "admin",
  "stats:read",
] as const;
export type Perm = (typeof PERMISSIONS)[number];

export const ROLE_PERMS: Record<Role, Perm[]> = {
  admin: [...PERMISSIONS],
  designer: ["print", "render", "templates:read", "templates:write", "jobs:manage", "stats:read"],
  operator: ["print", "render", "templates:read", "rolls:change", "stats:read"],
  kiosk: ["print", "render", "templates:read"],
};

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  locale: string;
  defaultPrinterId: string | null;
}

export type Principal =
  | { kind: "user"; id: string; name: string; user: PublicUser; perms: Set<Perm>; sessionHash: string }
  | {
      kind: "api_key";
      id: string;
      name: string;
      perms: Set<Perm>;
      printerIds: string[] | null;
      targetIds: string[] | null;
      confirmPrints: boolean;
    };

export const SESSION_DAYS = 30;
const LOCK_AFTER = 5;

export function toPublicUser(u: typeof schema.users.$inferSelect): PublicUser {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    role: u.role,
    locale: u.locale,
    defaultPrinterId: u.defaultPrinterId,
  };
}

export interface AdminUser extends PublicUser {
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  /** signs in through the identity provider (D-174); no local password */
  sso: boolean;
}

export function toAdminUser(u: typeof schema.users.$inferSelect): AdminUser {
  return { ...toPublicUser(u), disabled: !!u.disabledAt, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt, sso: !!u.oidcSub };
}

export class AuthService {
  private db: Db;
  private ipHits = new Map<string, number[]>();
  constructor(db: Db) {
    this.db = db;
  }

  needsSetup(): boolean {
    return !this.db.select({ id: schema.users.id }).from(schema.users).limit(1).get();
  }

  async createUser(input: {
    username: string;
    password: string;
    displayName: string;
    role: Role;
    locale?: string;
  }): Promise<PublicUser> {
    const policy = checkPasswordPolicy(input.password);
    if (policy)
      throw new AppError(400, "weak_password", policy, {
        errors: [{ path: "password", code: "weak_password", message: policy }],
      });
    const username = input.username.trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,64}$/.test(username))
      throw new AppError(400, "validation_failed", "Benutzername: 2–64 Zeichen a–z, 0–9, . _ -");
    if (this.db.select().from(schema.users).where(eq(schema.users.username, username)).get())
      throw new AppError(409, "username_taken", "Benutzername vergeben");
    const row = {
      id: newId("usr"),
      username,
      displayName: input.displayName.trim() || username,
      passwordHash: await hashPassword(input.password),
      role: input.role,
      locale: input.locale ?? "de",
      createdAt: nowIso(),
    };
    this.db.insert(schema.users).values(row).run();
    return toPublicUser({
      ...row,
      defaultPrinterId: null,
      disabledAt: null,
      lastLoginAt: null,
      failedLogins: 0,
      lockedUntil: null,
      oidcSub: null,
    });
  }

  /** Login brake: 10/min per IP; per user exponential lock after 5 failures, max 15 min (spec 12.2). */
  checkIpRate(ip: string) {
    const now = Date.now();
    const hits = (this.ipHits.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= 10)
      throw new AppError(429, "rate_limited", "Zu viele Anmeldeversuche", {
        headers: { "Retry-After": String(Math.ceil((60_000 - (now - hits[0]!)) / 1000)) },
      });
    hits.push(now);
    this.ipHits.set(ip, hits);
  }

  /** Verifies username/password incl. lockout (spec 12); returns the user row. */
  private async checkPassword(username: string, password: string) {
    const u = this.db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, username.trim().toLowerCase()))
      .get();
    if (!u || u.disabledAt) {
      await verifyPassword(
        "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$4gIvb0hoaL3Mn1rJ+3oQyOX9Ifn1yQDOyrWd6vgx4rE",
        password,
      );
      throw new AppError(401, "invalid_credentials", "Benutzername oder Passwort falsch");
    }
    if (u.lockedUntil && u.lockedUntil > nowIso()) {
      throw new AppError(429, "account_locked", "Zu viele Fehlversuche – bitte später erneut versuchen", {
        headers: { "Retry-After": String(Math.ceil((Date.parse(u.lockedUntil) - Date.now()) / 1000)) },
      });
    }
    // SSO accounts (D-174) carry no password hash; they never sign in locally
    if (u.passwordHash.startsWith("!") || !(await verifyPassword(u.passwordHash, password))) {
      const failed = u.failedLogins + 1;
      const lockMs = failed >= LOCK_AFTER ? Math.min(15 * 60_000, 2 ** (failed - LOCK_AFTER) * 15_000) : 0;
      this.db
        .update(schema.users)
        .set({
          failedLogins: failed,
          lockedUntil: lockMs ? new Date(Date.now() + lockMs).toISOString() : null,
        })
        .where(eq(schema.users.id, u.id))
        .run();
      throw new AppError(401, "invalid_credentials", "Benutzername oder Passwort falsch");
    }
    this.db
      .update(schema.users)
      .set({ failedLogins: 0, lockedUntil: null, lastLoginAt: nowIso() })
      .where(eq(schema.users.id, u.id))
      .run();
    return u;
  }

  /** HTTP Basic for the IPP server (spec 9.6): a principal without a session, or null. */
  async basicPrincipal(username: string, password: string): Promise<Principal | null> {
    try {
      const user = toPublicUser(await this.checkPassword(username, password));
      return { kind: "user", id: user.id, name: user.displayName, user, perms: new Set(ROLE_PERMS[user.role]), sessionHash: "" };
    } catch {
      return null;
    }
  }

  async login(
    username: string,
    password: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<{ token: string; user: PublicUser }> {
    const u = await this.checkPassword(username, password);
    return { token: this.startSession(u.id, meta), user: toPublicUser(u) };
  }

  /** New session for an already authenticated user (password or OIDC). */
  startSession(userId: string, meta: { ip?: string; userAgent?: string }): string {
    const token = newSessionToken();
    const now = new Date();
    this.db
      .insert(schema.sessions)
      .values({
        idHash: sha256(token),
        userId,
        createdAt: now.toISOString(),
        lastSeenAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + SESSION_DAYS * 86400_000).toISOString(),
        ip: meta.ip ?? null,
        userAgent: meta.userAgent?.slice(0, 300) ?? null,
      })
      .run();
    return token;
  }

  /**
   * OIDC sign-in (spec 12, D-174): the account is found by `sub`; unknown subjects get a new account. `role` comes
   * from the group mapping – null means "no mapping configured", which keeps an existing account's role.
   */
  oidcSignIn(c: { sub: string; username: string; displayName: string; role: Role | null; defaultRole: Role | null; locale?: string }): PublicUser {
    const now = nowIso();
    const u = this.db.select().from(schema.users).where(eq(schema.users.oidcSub, c.sub)).get();
    if (u) {
      if (u.disabledAt) throw new AppError(403, "account_disabled", "Konto deaktiviert");
      const role = c.role ?? u.role;
      this.db.update(schema.users).set({ role, lastLoginAt: now, displayName: c.displayName || u.displayName }).where(eq(schema.users.id, u.id)).run();
      return toPublicUser({ ...u, role, displayName: c.displayName || u.displayName });
    }
    const role = c.role ?? c.defaultRole;
    if (!role) throw new AppError(403, "oidc_no_role", "Keine Tagwerk-Rolle für dieses Konto");
    const base = c.username.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56) || "user";
    let username = base.length >= 2 ? base : `${base}-sso`;
    for (let i = 2; this.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.username, username)).get(); i++) username = `${base}-${i}`;
    const row = {
      id: newId("usr"),
      username,
      displayName: c.displayName.trim() || username,
      passwordHash: "!oidc",
      role,
      locale: c.locale === "en" ? "en" : "de",
      createdAt: now,
      lastLoginAt: now,
      oidcSub: c.sub,
    };
    this.db.insert(schema.users).values(row).run();
    return toPublicUser({ ...row, defaultPrinterId: null, disabledAt: null, failedLogins: 0, lockedUntil: null });
  }

  logout(sessionHash: string) {
    this.db.delete(schema.sessions).where(eq(schema.sessions.idHash, sessionHash)).run();
  }

  /** Resolves a session cookie; sliding expiry (spec 6.1). */
  sessionPrincipal(token: string): Principal | null {
    const idHash = sha256(token);
    const row = this.db
      .select({ s: schema.sessions, u: schema.users })
      .from(schema.sessions)
      .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
      .where(and(eq(schema.sessions.idHash, idHash), gt(schema.sessions.expiresAt, nowIso())))
      .get();
    if (!row || row.u.disabledAt) return null;
    const now = Date.now();
    if (now - Date.parse(row.s.lastSeenAt) > 60_000) {
      this.db
        .update(schema.sessions)
        .set({
          lastSeenAt: new Date(now).toISOString(),
          expiresAt: new Date(now + SESSION_DAYS * 86400_000).toISOString(),
        })
        .where(eq(schema.sessions.idHash, idHash))
        .run();
    }
    const user = toPublicUser(row.u);
    return {
      kind: "user",
      id: user.id,
      name: user.displayName,
      user,
      perms: new Set(ROLE_PERMS[user.role]),
      sessionHash: idHash,
    };
  }

  apiKeyPrincipal(token: string): Principal | null {
    if (!token.startsWith("tw_")) return null;
    const key = this.db
      .select()
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.tokenHash, sha256(token)))
      .get();
    if (!key || key.revokedAt || (key.expiresAt && key.expiresAt < nowIso())) return null;
    this.db.update(schema.apiKeys).set({ lastUsedAt: nowIso() }).where(eq(schema.apiKeys.id, key.id)).run();
    const perms = new Set<Perm>(
      key.scopes.filter((s): s is Perm => (PERMISSIONS as readonly string[]).includes(s)),
    );
    if (perms.has("printers:manage")) perms.add("rolls:change");
    return {
      kind: "api_key",
      id: key.id,
      name: key.name,
      perms,
      printerIds: key.printerIds ?? null,
      targetIds: key.targetIds ?? null,
      confirmPrints: key.confirmPrints,
    };
  }

  listApiKeys() {
    return this.db
      .select()
      .from(schema.apiKeys)
      .orderBy(schema.apiKeys.createdAt)
      .all()
      .map((k) => apiKeyDto(k));
  }

  apiKey(id: string) {
    const k = this.db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id)).get();
    if (!k) throw new AppError(404, "not_found", "API-Key nicht gefunden");
    return k;
  }

  updateApiKey(
    id: string,
    patch: { name?: string; scopes?: Perm[]; printerIds?: string[] | null; targetIds?: string[] | null; confirmPrints?: boolean; expiresAt?: string | null },
  ) {
    const k = this.apiKey(id);
    if (k.revokedAt) throw new AppError(409, "revoked", "API-Key ist widerrufen");
    const set: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(patch)) if (v !== undefined) set[key] = v;
    if (Object.keys(set).length) this.db.update(schema.apiKeys).set(set).where(eq(schema.apiKeys.id, id)).run();
    return apiKeyDto(this.apiKey(id));
  }

  /** Revocation keeps the row (statistics and job history refer to it). */
  revokeApiKey(id: string) {
    const k = this.apiKey(id);
    if (!k.revokedAt) this.db.update(schema.apiKeys).set({ revokedAt: nowIso() }).where(eq(schema.apiKeys.id, id)).run();
    return apiKeyDto(this.apiKey(id));
  }

  createApiKey(input: {
    name: string;
    scopes: Perm[];
    printerIds?: string[] | null;
    targetIds?: string[] | null;
    createdBy: string;
    expiresAt?: string;
    confirmPrints?: boolean;
  }) {
    const token = newApiKeyToken();
    const row = {
      id: newId("key"),
      name: input.name,
      tokenPrefix: token.slice(3, 11),
      tokenHash: sha256(token),
      scopes: input.scopes,
      printerIds: input.printerIds ?? null,
      targetIds: input.targetIds ?? null,
      confirmPrints: input.confirmPrints ?? false,
      createdBy: input.createdBy,
      createdAt: nowIso(),
      expiresAt: input.expiresAt ?? null,
    };
    this.db.insert(schema.apiKeys).values(row).run();
    return { token, key: apiKeyDto({ ...row, lastUsedAt: null, revokedAt: null }) };
  }

  async changePassword(userId: string, current: string, next: string) {
    const u = this.db.select().from(schema.users).where(eq(schema.users.id, userId)).get();
    if (!u) throw unauthorized();
    if (!(await verifyPassword(u.passwordHash, current)))
      throw new AppError(400, "invalid_credentials", "Aktuelles Passwort falsch");
    const policy = checkPasswordPolicy(next);
    if (policy) throw new AppError(400, "weak_password", policy);
    this.db
      .update(schema.users)
      .set({ passwordHash: await hashPassword(next) })
      .where(eq(schema.users.id, userId))
      .run();
  }

  setDefaultPrinter(userId: string, printerId: string | null) {
    this.db
      .update(schema.users)
      .set({ defaultPrinterId: printerId })
      .where(eq(schema.users.id, userId))
      .run();
  }

  pruneSessions() {
    const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString();
    this.db.delete(schema.sessions).where(lt(schema.sessions.expiresAt, cutoff)).run();
  }

  listUsers(includeDisabled = false): AdminUser[] {
    const q = this.db.select().from(schema.users);
    return (includeDisabled ? q : q.where(isNull(schema.users.disabledAt)))
      .all()
      .sort((a, b) => a.username.localeCompare(b.username))
      .map(toAdminUser);
  }

  getUser(id: string): AdminUser | undefined {
    const u = this.db.select().from(schema.users).where(eq(schema.users.id, id)).get();
    return u ? toAdminUser(u) : undefined;
  }

  /**
   * PATCH /users/{id} (spec 10.9, D-172): name, role, language, disable/enable, password reset. Disabling and a new
   * password end all sessions of the user; the last active admin can neither be demoted nor disabled.
   */
  async updateUser(
    id: string,
    patch: { displayName?: string; role?: Role; locale?: string; disabled?: boolean; password?: string },
    actorId?: string,
  ): Promise<AdminUser> {
    const u = this.db.select().from(schema.users).where(eq(schema.users.id, id)).get();
    if (!u) throw new AppError(404, "not_found", "Benutzer nicht gefunden");
    const losesAdmin = u.role === "admin" && !u.disabledAt && ((patch.role && patch.role !== "admin") || patch.disabled === true);
    if (losesAdmin) {
      const admins = this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.role, "admin"), isNull(schema.users.disabledAt)))
        .all();
      if (admins.length <= 1) throw new AppError(409, "last_admin", "Der letzte Admin kann nicht herabgestuft oder deaktiviert werden");
    }
    if (patch.disabled === true && actorId === id) throw new AppError(409, "self_disable", "Das eigene Konto kann nicht deaktiviert werden");
    const set: Partial<typeof schema.users.$inferInsert> = {};
    if (patch.displayName !== undefined) set.displayName = patch.displayName.trim() || u.username;
    if (patch.role !== undefined) set.role = patch.role;
    if (patch.locale !== undefined) set.locale = patch.locale;
    if (patch.disabled !== undefined) set.disabledAt = patch.disabled ? (u.disabledAt ?? nowIso()) : null;
    if (patch.password !== undefined) {
      const policy = checkPasswordPolicy(patch.password);
      if (policy)
        throw new AppError(400, "weak_password", policy, { errors: [{ path: "password", code: "weak_password", message: policy }] });
      set.passwordHash = await hashPassword(patch.password);
      set.failedLogins = 0;
      set.lockedUntil = null;
    }
    if (Object.keys(set).length) this.db.update(schema.users).set(set).where(eq(schema.users.id, id)).run();
    if (patch.disabled === true || patch.password !== undefined)
      this.db.delete(schema.sessions).where(eq(schema.sessions.userId, id)).run();
    return this.getUser(id)!;
  }
}

export function requirePerm(p: Principal | undefined, perm: Perm): Principal {
  if (!p) throw unauthorized();
  if (!p.perms.has(perm)) throw forbidden(`Recht "${perm}" fehlt`);
  return p;
}

export function apiKeyDto(k: typeof schema.apiKeys.$inferSelect) {
  return {
    id: k.id,
    name: k.name,
    tokenPrefix: k.tokenPrefix,
    scopes: k.scopes,
    printerIds: k.printerIds ?? null,
    targetIds: k.targetIds ?? null,
    confirmPrints: k.confirmPrints,
    createdBy: k.createdBy,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt,
    expiresAt: k.expiresAt,
    revokedAt: k.revokedAt,
  };
}
