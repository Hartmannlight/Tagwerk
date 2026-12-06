// Designer autosave (spec 10.4, DES-05): one draft per user and template ("new" = not yet saved template).
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { schema, type Db } from "../../db/index.ts";
import { AppError } from "../../lib/errors.ts";
import { nowIso } from "../../lib/ids.ts";

const MAX_DRAFT_BYTES = 2 * 1024 * 1024;

export class DraftService {
  private db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  private where(userId: string, templateId: string) {
    return and(
      eq(schema.drafts.userId, userId),
      templateId === "new" ? isNull(schema.drafts.templateId) : eq(schema.drafts.templateId, templateId),
    );
  }

  get(userId: string, templateId: string) {
    const d = this.db.select().from(schema.drafts).where(this.where(userId, templateId)).get();
    return d ? { templateId: d.templateId ?? "new", baseVersion: d.baseVersion, document: d.document, updatedAt: d.updatedAt } : null;
  }

  /** The draft is stored as sent (it may be invalid while editing); only its size is limited. */
  put(userId: string, templateId: string, input: { document: unknown; baseVersion?: number | null }) {
    if (JSON.stringify(input.document ?? null).length > MAX_DRAFT_BYTES)
      throw new AppError(413, "payload_too_large", "Entwurf zu groß (max. 2 MB)");
    const now = nowIso();
    const existing = this.db.select().from(schema.drafts).where(this.where(userId, templateId)).get();
    const values = {
      document: input.document as Record<string, unknown>,
      baseVersion: input.baseVersion ?? null,
      updatedAt: now,
    };
    if (existing) this.db.update(schema.drafts).set(values).where(eq(schema.drafts.id, existing.id)).run();
    else
      this.db
        .insert(schema.drafts)
        .values({ id: randomUUID(), userId, templateId: templateId === "new" ? null : templateId, ...values })
        .run();
    return this.get(userId, templateId)!;
  }

  delete(userId: string, templateId: string) {
    this.db.delete(schema.drafts).where(this.where(userId, templateId)).run();
  }
}
