// Audit log (spec 12.8).
import { and, desc, eq, like, lt, or, type SQL } from "drizzle-orm";
import { decodeCursor, encodeCursor } from "../../lib/pagination.ts";
import { schema, type Db } from "../../db/index.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import type { Principal } from "../auth/service.ts";

export class AuditService {
  private db: Db;
  constructor(db: Db) {
    this.db = db;
  }
  log(
    actor: Pick<Principal, "kind" | "id"> | { kind: "system" | "node"; id: string | null },
    action: string,
    entity: { type?: string; id?: string } = {},
    details: Record<string, unknown> = {},
    ip?: string,
  ) {
    this.db
      .insert(schema.auditLog)
      .values({
        id: newId("aud"),
        at: nowIso(),
        actorType: actor.kind,
        actorId: actor.id,
        action,
        entityType: entity.type ?? null,
        entityId: entity.id ?? null,
        details,
        ip: ip ?? null,
      })
      .run();
  }
  /** Newest first; `action` matches a prefix ("user." → all user changes), `actor` an actor id (spec 10.9 audit view). */
  list(f: { limit?: number; cursor?: string; action?: string; actor?: string } = {}) {
    const conds: SQL[] = [];
    if (f.action) conds.push(like(schema.auditLog.action, `${f.action.replace(/[%_]/g, "")}%`));
    if (f.actor) conds.push(eq(schema.auditLog.actorId, f.actor));
    const cur = decodeCursor<{ a: string; i: string }>(f.cursor);
    if (cur) conds.push(or(lt(schema.auditLog.at, cur.a), and(eq(schema.auditLog.at, cur.a), lt(schema.auditLog.id, cur.i)))!);
    const limit = f.limit ?? 100;
    const rows = this.db
      .select()
      .from(schema.auditLog)
      .where(and(...conds))
      .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit);
    // readable actor names (users and API keys), resolved once per page
    const users = new Map(this.db.select({ id: schema.users.id, name: schema.users.username }).from(schema.users).all().map((u) => [u.id, u.name]));
    const keys = new Map(this.db.select({ id: schema.apiKeys.id, name: schema.apiKeys.name }).from(schema.apiKeys).all().map((k) => [k.id, k.name]));
    const last = items.at(-1);
    return {
      items: items.map((r) => ({
        ...r,
        actorName: r.actorId ? (r.actorType === "api_key" ? keys.get(r.actorId) : users.get(r.actorId)) ?? null : null,
      })),
      nextCursor: rows.length > limit && last ? encodeCursor({ a: last.at, i: last.id }) : null,
    };
  }
}
