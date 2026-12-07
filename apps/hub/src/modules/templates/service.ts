// Templates, versions, quick formats (spec 3.9, 6.3). M1: quick-format seeding, read access, basic writes.
import { and, desc, eq, like, or, sql } from "drizzle-orm";
import {
  QUICK_FORMATS,
  canonicalJson,
  contractHash,
  diffContract,
  parseDocument,
  type LabelDocument,
} from "@tagwerk/label-format";
import { schema, type Db } from "../../db/index.ts";
import { AppError, conflict, notFound } from "../../lib/errors.ts";
import { nowIso } from "../../lib/ids.ts";
import type { EventBus } from "../events/bus.ts";

export type TemplateRow = typeof schema.templates.$inferSelect;

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class TemplateService {
  private db: Db;
  private bus: EventBus;
  constructor(db: Db, bus: EventBus) {
    this.db = db;
    this.bus = bus;
  }

  /** Installs/updates built-in quick formats (kind "quickformat"); a changed document becomes a new version. */
  seedQuickFormats() {
    for (const qf of QUICK_FORMATS) {
      const t = this.db.select().from(schema.templates).where(eq(schema.templates.id, qf.id)).get();
      if (!t) {
        this.insertTemplate({
          id: qf.id,
          kind: "quickformat",
          name: qf.name.de,
          description: null,
          tags: ["schnellformat"],
          document: qf.document,
          createdBy: null,
          changeNote: "built-in",
        });
        continue;
      }
      const cur = this.version(qf.id, t.currentVersion);
      if (cur && canonicalJson(cur.document) !== canonicalJson(qf.document)) {
        this.addVersion(qf.id, qf.document, "built-in update", null);
      }
    }
  }

  private insertTemplate(input: {
    id: string;
    kind: TemplateRow["kind"];
    name: string;
    description: string | null;
    tags: string[];
    document: LabelDocument;
    createdBy: string | null;
    changeNote?: string;
    recommendedMediaProfileIds?: string[];
  }) {
    const now = nowIso();
    this.db.transaction((tx) => {
      tx.insert(schema.templates)
        .values({
          id: input.id,
          kind: input.kind,
          name: input.name,
          description: input.description,
          tags: input.tags,
          currentVersion: 1,
          recommendedMediaProfileIds: input.recommendedMediaProfileIds ?? [],
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      tx.insert(schema.templateVersions)
        .values({
          templateId: input.id,
          version: 1,
          document: input.document as unknown as Record<string, unknown>,
          contractHash: contractHash(input.document.fields),
          changeNote: input.changeNote ?? null,
          createdBy: input.createdBy,
          createdAt: now,
        })
        .run();
    });
  }

  private addVersion(
    id: string,
    document: LabelDocument,
    changeNote: string | null,
    createdBy: string | null,
  ): number {
    return this.db.transaction((tx) => {
      const t = tx.select().from(schema.templates).where(eq(schema.templates.id, id)).get()!;
      const v = t.currentVersion + 1;
      const now = nowIso();
      tx.insert(schema.templateVersions)
        .values({
          templateId: id,
          version: v,
          document: document as unknown as Record<string, unknown>,
          contractHash: contractHash(document.fields),
          changeNote,
          createdBy,
          createdAt: now,
        })
        .run();
      tx.update(schema.templates)
        .set({ currentVersion: v, updatedAt: now, thumbnailBlob: null })
        .where(eq(schema.templates.id, id))
        .run();
      return v;
    });
  }

  /** New version without the optimistic check (import of an existing component). */
  appendVersion(id: string, document: LabelDocument, changeNote: string | null, userId: string | null): number {
    const parsed = parseDocument(document);
    if (!parsed.ok)
      throw new AppError(422, "validation_failed", "Dokument ungültig", { diagnostics: parsed.diagnostics });
    const v = this.addVersion(id, parsed.doc, changeNote, userId);
    this.bus.emit("template.updated", { id, version: v });
    return v;
  }

  /** Copy of the current version as a new template (spec 10.3 card action). */
  duplicate(id: string, userId: string | null, name?: string) {
    const t = this.get(id);
    if (!t) throw notFound("Vorlage");
    const doc = this.version(id, t.currentVersion)!.document;
    const newName = name ?? `${t.name} (Kopie)`;
    const base = slugify(name ?? `${t.id}-kopie`).slice(0, 60);
    let newId = base;
    for (let i = 2; this.get(newId); i++) newId = `${base}-${i}`;
    return this.create(
      {
        id: newId,
        name: newName,
        description: t.description ?? undefined,
        tags: (t.tags as string[]).filter((x) => x !== "schnellformat"),
        document: doc,
        recommendedMediaProfileIds: t.recommendedMediaProfileIds as string[],
        changeNote: `Kopie von ${t.id}@${t.currentVersion}`,
        kind: t.kind === "component" ? "component" : "template",
      },
      userId,
    );
  }

  /** Documents of all components a document references (recursively), keyed `${id}@${version}` (spec 3.3.6). */
  componentsFor(doc: LabelDocument): Record<string, LabelDocument> {
    const out: Record<string, LabelDocument> = {};
    const visit = (d: LabelDocument) => {
      for (const c of references(d).components) {
        const key = `${c.id}@${c.version}`;
        if (key in out) continue;
        const v = this.version(c.id, c.version);
        if (!v) continue; // reported as component_missing by the engine
        out[key] = v.document;
        visit(v.document);
      }
    };
    visit(doc);
    return out;
  }

  setThumbnail(id: string, blobId: string) {
    this.db.update(schema.templates).set({ thumbnailBlob: blobId }).where(eq(schema.templates.id, id)).run();
  }

  get(id: string): TemplateRow | undefined {
    return this.db.select().from(schema.templates).where(eq(schema.templates.id, id)).get();
  }

  version(id: string, v: number) {
    const row = this.db
      .select()
      .from(schema.templateVersions)
      .where(and(eq(schema.templateVersions.templateId, id), eq(schema.templateVersions.version, v)))
      .get();
    return row ? { ...row, document: row.document as unknown as LabelDocument } : undefined;
  }

  versions(id: string) {
    return this.db
      .select({
        version: schema.templateVersions.version,
        changeNote: schema.templateVersions.changeNote,
        createdAt: schema.templateVersions.createdAt,
        createdBy: schema.templateVersions.createdBy,
        contractHash: schema.templateVersions.contractHash,
      })
      .from(schema.templateVersions)
      .where(eq(schema.templateVersions.templateId, id))
      .orderBy(desc(schema.templateVersions.version))
      .all();
  }

  /** "inventar" | "inventar@3" → template + version document. */
  resolveRef(ref: string) {
    const m = /^([^@]+)(?:@(\d+))?$/.exec(ref);
    if (!m) throw new AppError(400, "validation_failed", `Ungültige Vorlagenreferenz "${ref}"`);
    const t = this.get(m[1]!);
    if (!t) throw notFound(`Vorlage "${m[1]}"`);
    const v = m[2] ? Number(m[2]) : t.currentVersion;
    const ver = this.version(t.id, v);
    if (!ver) throw notFound(`Version ${v} von "${t.id}"`);
    return { template: t, version: v, document: ver.document };
  }

  list(filter: {
    q?: string;
    tag?: string;
    kind?: string;
    favorite?: boolean;
    archived?: boolean;
    sort?: "name" | "updated" | "used";
  }) {
    const conds = [eq(schema.templates.archived, filter.archived ?? false)];
    if (filter.kind) conds.push(eq(schema.templates.kind, filter.kind as TemplateRow["kind"]));
    if (filter.favorite !== undefined) conds.push(eq(schema.templates.favorite, filter.favorite));
    if (filter.q)
      conds.push(
        or(
          like(schema.templates.name, `%${filter.q}%`),
          like(schema.templates.id, `%${filter.q}%`),
          like(schema.templates.description, `%${filter.q}%`),
          like(schema.templates.tags, `%${JSON.stringify(filter.q).slice(1, -1)}%`),
        )!,
      );
    if (filter.tag)
      conds.push(sql`exists (select 1 from json_each(${schema.templates.tags}) where json_each.value = ${filter.tag})`);
    const order =
      filter.sort === "updated"
        ? desc(schema.templates.updatedAt)
        : filter.sort === "used"
          ? desc(schema.templates.printCount)
          : sql`${schema.templates.name} COLLATE NOCASE`;
    return this.db
      .select()
      .from(schema.templates)
      .where(and(...conds))
      .orderBy(order)
      .all();
  }

  create(
    input: {
      id?: string;
      name: string;
      description?: string;
      tags?: string[];
      document: unknown;
      recommendedMediaProfileIds?: string[];
      changeNote?: string;
      kind?: "template" | "component";
    },
    userId: string | null,
  ) {
    const parsed = parseDocument(input.document);
    if (!parsed.ok)
      throw new AppError(422, "validation_failed", "Dokument ungültig", { diagnostics: parsed.diagnostics });
    const id = input.id ?? slugify(input.name);
    if (!SLUG.test(id)) throw new AppError(400, "validation_failed", "ID: a–z, 0–9, - (max. 64)");
    if (this.get(id)) throw conflict("template_exists", `Vorlage "${id}" existiert bereits`);
    this.insertTemplate({
      id,
      kind: input.kind ?? "template",
      name: input.name,
      description: input.description ?? null,
      tags: input.tags ?? [],
      document: parsed.doc,
      createdBy: userId,
      changeNote: input.changeNote,
      recommendedMediaProfileIds: input.recommendedMediaProfileIds,
    });
    this.bus.emit("template.updated", { id, version: 1 });
    return this.get(id)!;
  }

  update(
    id: string,
    input: { document: unknown; changeNote?: string; expectedVersion: number },
    userId: string | null,
  ) {
    const t = this.get(id);
    if (!t) throw notFound("Vorlage");
    if (t.kind === "quickformat") throw new AppError(403, "forbidden", "Schnellformate sind eingebaut");
    if (t.currentVersion !== input.expectedVersion)
      throw conflict(
        "version_conflict",
        `Vorlage wurde zwischenzeitlich geändert (aktuell v${t.currentVersion})`,
      );
    const parsed = parseDocument(input.document);
    if (!parsed.ok)
      throw new AppError(422, "validation_failed", "Dokument ungültig", { diagnostics: parsed.diagnostics });
    const before = this.version(id, t.currentVersion)!.document;
    const v = this.addVersion(id, parsed.doc, input.changeNote ?? null, userId);
    const change = diffContract(before.fields, parsed.doc.fields);
    this.bus.emit("template.updated", { id, version: v });
    return {
      template: this.get(id)!,
      version: v,
      contractChanged: change.changed,
      contract: change,
      affectedClients: change.changed ? this.clients(id).map((c) => c.name) : [],
    };
  }

  /** API keys that printed or rendered this template in the last `days` days (contract warning, spec 6.3). */
  clients(id: string, days = 90) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    return this.db
      .select({
        id: schema.apiKeys.id,
        name: schema.apiKeys.name,
        lastUsedAt: sql<string>`max(${schema.jobs.createdAt})`,
        jobs: sql<number>`count(*)`,
      })
      .from(schema.jobs)
      .innerJoin(schema.apiKeys, eq(schema.apiKeys.id, schema.jobs.apiKeyId))
      .where(and(eq(schema.jobs.templateId, id), sql`${schema.jobs.createdAt} >= ${since}`, sql`${schema.apiKeys.revokedAt} is null`))
      .groupBy(schema.apiKeys.id)
      .orderBy(desc(sql`max(${schema.jobs.createdAt})`))
      .all();
  }

  patch(
    id: string,
    p: {
      name?: string;
      description?: string | null;
      tags?: string[];
      favorite?: boolean;
      archived?: boolean;
      recommendedMediaProfileIds?: string[];
    },
  ) {
    const t = this.get(id);
    if (!t) throw notFound("Vorlage");
    this.db
      .update(schema.templates)
      .set({ ...p, updatedAt: nowIso() })
      .where(eq(schema.templates.id, id))
      .run();
    return this.get(id)!;
  }

  remove(id: string) {
    const t = this.get(id);
    if (!t) throw notFound("Vorlage");
    if (t.kind === "quickformat") throw new AppError(403, "forbidden", "Schnellformate sind eingebaut");
    const printed = this.db
      .select({ n: sql<number>`count(*)` })
      .from(schema.jobs)
      .where(eq(schema.jobs.templateId, id))
      .get()!.n;
    if (printed > 0) throw conflict("template_in_use", "Vorlage wurde bereits gedruckt – bitte archivieren");
    this.db.delete(schema.templates).where(eq(schema.templates.id, id)).run();
  }

  markPrinted(tx: Pick<Db, "update">, id: string, labels: number) {
    tx.update(schema.templates)
      .set({ printCount: sql`${schema.templates.printCount} + ${labels}`, lastPrintedAt: nowIso() })
      .where(eq(schema.templates.id, id))
      .run();
  }
}

/** Asset ids and component references used anywhere in a document. */
export function references(doc: unknown) {
  const assets = new Set<string>();
  const components = new Map<string, { id: string; version: number }>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.assetId === "string" && o.assetId.startsWith("sha256:")) assets.add(o.assetId);
    if (o.type === "component" && typeof o.componentId === "string" && typeof o.version === "number")
      components.set(`${o.componentId}@${o.version}`, { id: o.componentId, version: o.version });
    for (const [k, x] of Object.entries(o)) if (k !== "assets") walk(x);
  };
  walk(doc);
  return { assets: [...assets], components: [...components.values()] };
}

export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || "vorlage";
}
