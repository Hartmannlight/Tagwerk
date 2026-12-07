// Targets (spec 1 INT-03, 5.2 `targets`, 5.4 routing): a named route to an ordered list of printers with an optional
// media profile. Foreign software only knows the target slug.
import { asc, eq } from "drizzle-orm";
import { schema, type Db } from "../../db/index.ts";
import { AppError, conflict, notFound } from "../../lib/errors.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import type { MediaService } from "../media/service.ts";
import type { PrinterRow, PrinterService } from "../printers/service.ts";

export type TargetRow = typeof schema.targets.$inferSelect;

export interface TargetInput {
  slug: string;
  name: string;
  description?: string | null;
  mediaProfileId?: string | null;
  printerIds: string[];
}

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface Route {
  target: TargetRow;
  printer: PrinterRow;
  /** set when no printer of the list fits: the job is created held (`no_printer_for_target`) */
  hold?: { reason: "no_printer_for_target"; details: Record<string, unknown> };
}

export class TargetService {
  private db: Db;
  private printers: PrinterService;
  private media: MediaService;
  constructor(db: Db, printers: PrinterService, media: MediaService) {
    this.db = db;
    this.printers = printers;
    this.media = media;
  }

  list(): TargetRow[] {
    return this.db.select().from(schema.targets).orderBy(asc(schema.targets.name)).all();
  }
  /** by id or slug */
  find(ref: string): TargetRow | undefined {
    return (
      this.db.select().from(schema.targets).where(eq(schema.targets.id, ref)).get() ??
      this.db.select().from(schema.targets).where(eq(schema.targets.slug, ref)).get()
    );
  }
  require(ref: string): TargetRow {
    const t = this.find(ref);
    if (!t) throw notFound(`Ziel "${ref}"`);
    return t;
  }

  private check(input: Partial<TargetInput>, selfId?: string) {
    if (input.slug !== undefined) {
      if (!SLUG_RE.test(input.slug))
        throw new AppError(422, "validation_failed", "Slug: Kleinbuchstaben, Ziffern und Bindestrich (max. 63)", {
          errors: [{ path: "slug", code: "invalid_slug", message: "ungültiger Slug" }],
        });
      const other = this.db.select().from(schema.targets).where(eq(schema.targets.slug, input.slug)).get();
      if (other && other.id !== selfId) throw conflict("slug_taken", `Slug "${input.slug}" ist vergeben`);
    }
    for (const id of input.printerIds ?? [])
      if (!this.printers.get(id) || this.printers.get(id)!.deleted) throw notFound(`Drucker "${id}"`);
    if (input.printerIds && new Set(input.printerIds).size !== input.printerIds.length)
      throw new AppError(422, "validation_failed", "Drucker doppelt in der Liste");
    if (input.mediaProfileId && !this.media.profile(input.mediaProfileId)) throw notFound(`Medienprofil "${input.mediaProfileId}"`);
  }

  create(input: TargetInput): TargetRow {
    this.check(input);
    const row = {
      id: newId("tgt"),
      slug: input.slug,
      name: input.name,
      description: input.description ?? null,
      mediaProfileId: input.mediaProfileId ?? null,
      printerIds: input.printerIds,
      createdAt: nowIso(),
    };
    this.db.insert(schema.targets).values(row).run();
    return row;
  }

  update(ref: string, patch: Partial<TargetInput>): TargetRow {
    const t = this.require(ref);
    this.check(patch, t.id);
    const set: Partial<TargetRow> = {};
    if (patch.slug !== undefined) set.slug = patch.slug;
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.mediaProfileId !== undefined) set.mediaProfileId = patch.mediaProfileId;
    if (patch.printerIds !== undefined) set.printerIds = patch.printerIds;
    if (Object.keys(set).length) this.db.update(schema.targets).set(set).where(eq(schema.targets.id, t.id)).run();
    return this.require(t.id);
  }

  remove(ref: string) {
    const t = this.require(ref);
    this.db.delete(schema.targets).where(eq(schema.targets.id, t.id)).run();
  }

  private hasProfile(p: PrinterRow, profileId: string | null): boolean {
    if (!profileId) return true;
    const roll = p.loadedRollId ? this.media.roll(p.loadedRollId) : undefined;
    return roll?.profileId === profileId;
  }

  /**
   * Spec 5.4: the first printer of the list that is enabled, online and has the profile loaded; if none is online,
   * the first with the profile (the job waits); none fits → first usable printer of the list with hold
   * `no_printer_for_target`. An empty or fully deleted list is an error (nothing to attach the job to).
   */
  route(ref: string): Route {
    const target = this.require(ref);
    const printers = target.printerIds
      .map((id) => this.printers.get(id))
      .filter((p): p is PrinterRow => !!p && !p.deleted && p.adopted);
    if (!printers.length) throw new AppError(422, "no_printer_for_target", `Ziel "${target.slug}" hat keinen Drucker`);
    const usable = printers.filter((p) => p.enabled);
    const online = usable.find((p) => this.printers.online(p) && this.hasProfile(p, target.mediaProfileId));
    if (online) return { target, printer: online };
    const waiting = usable.find((p) => this.hasProfile(p, target.mediaProfileId));
    if (waiting) return { target, printer: waiting };
    return {
      target,
      printer: usable[0] ?? printers[0]!,
      hold: {
        reason: "no_printer_for_target",
        details: { targetId: target.id, mediaProfileId: target.mediaProfileId, printerIds: target.printerIds },
      },
    };
  }

  dto(t: TargetRow) {
    return {
      id: t.id,
      slug: t.slug,
      name: t.name,
      description: t.description,
      mediaProfileId: t.mediaProfileId,
      printerIds: t.printerIds,
      createdAt: t.createdAt,
    };
  }
}
