// Audit log (spec 12.8).
import { desc } from "drizzle-orm";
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
  list(limit = 100) {
    return this.db.select().from(schema.auditLog).orderBy(desc(schema.auditLog.at)).limit(limit).all();
  }
}
