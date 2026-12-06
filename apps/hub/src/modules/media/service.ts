// Media profiles & rolls (spec 5.2, 5.5). Invariant: at most one loaded roll per printer, printers.loaded_roll_id points to it.
import { and, asc, eq } from "drizzle-orm";
import { schema, type Db } from "../../db/index.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import type { EventBus } from "../events/bus.ts";

export type MediaProfile = typeof schema.mediaProfiles.$inferSelect;
export type MediaRoll = typeof schema.mediaRolls.$inferSelect;

export const DEFAULT_PROFILES: Omit<MediaProfile, "id" | "archived">[] = [
  {
    name: "50 × 25 mm",
    widthMm: 50,
    lengthMm: 25,
    gapMm: 2,
    sensing: "gap",
    material: "direct_thermal",
    cornerRadiusMm: 1,
    color: "#ffffff",
    vendorSku: null,
    labelsPerRoll: 1000,
    rollLengthMm: null,
    priceCents: null,
    notes: null,
  },
  {
    name: "57 × 32 mm",
    widthMm: 57,
    lengthMm: 32,
    gapMm: 3,
    sensing: "gap",
    material: "direct_thermal",
    cornerRadiusMm: 1,
    color: "#ffffff",
    vendorSku: null,
    labelsPerRoll: 1000,
    rollLengthMm: null,
    priceCents: null,
    notes: null,
  },
  {
    name: "100 × 150 mm (Versand)",
    widthMm: 100,
    lengthMm: 150,
    gapMm: 3,
    sensing: "gap",
    material: "direct_thermal",
    cornerRadiusMm: 0,
    color: "#ffffff",
    vendorSku: null,
    labelsPerRoll: 500,
    rollLengthMm: null,
    priceCents: null,
    notes: null,
  },
  {
    name: "50 mm endlos",
    widthMm: 50,
    lengthMm: null,
    gapMm: 0,
    sensing: "continuous",
    material: "direct_thermal",
    cornerRadiusMm: 0,
    color: "#ffffff",
    vendorSku: null,
    labelsPerRoll: null,
    rollLengthMm: 30000,
    priceCents: null,
    notes: null,
  },
];

export class MediaService {
  private db: Db;
  private bus: EventBus;
  constructor(db: Db, bus: EventBus) {
    this.db = db;
    this.bus = bus;
  }

  seedDefaults() {
    if (this.db.select().from(schema.mediaProfiles).limit(1).get()) return;
    for (const p of DEFAULT_PROFILES)
      this.db
        .insert(schema.mediaProfiles)
        .values({ id: newId("mpf"), ...p })
        .run();
  }

  profiles(includeArchived = false) {
    const q = this.db.select().from(schema.mediaProfiles);
    return (includeArchived ? q : q.where(eq(schema.mediaProfiles.archived, false)))
      .orderBy(asc(schema.mediaProfiles.name))
      .all();
  }
  profile(id: string) {
    return this.db.select().from(schema.mediaProfiles).where(eq(schema.mediaProfiles.id, id)).get();
  }
  createProfile(p: Omit<MediaProfile, "id" | "archived"> & { archived?: boolean }) {
    const id = newId("mpf");
    this.db
      .insert(schema.mediaProfiles)
      .values({ id, ...p })
      .run();
    return this.profile(id)!;
  }
  patchProfile(id: string, p: Partial<Omit<MediaProfile, "id">>) {
    if (!this.profile(id)) throw notFound("Medienprofil");
    this.db.update(schema.mediaProfiles).set(p).where(eq(schema.mediaProfiles.id, id)).run();
    return this.profile(id)!;
  }

  rolls(filter: { status?: MediaRoll["status"]; printerId?: string } = {}) {
    const conds = [];
    if (filter.status) conds.push(eq(schema.mediaRolls.status, filter.status));
    if (filter.printerId) conds.push(eq(schema.mediaRolls.printerId, filter.printerId));
    return this.db
      .select()
      .from(schema.mediaRolls)
      .where(and(...conds))
      .orderBy(asc(schema.mediaRolls.createdAt))
      .all();
  }
  roll(id: string) {
    return this.db.select().from(schema.mediaRolls).where(eq(schema.mediaRolls.id, id)).get();
  }
  createRoll(input: { profileId: string; label?: string; quantity?: number; warnThreshold?: number }) {
    const prof = this.profile(input.profileId);
    if (!prof) throw notFound("Medienprofil");
    const qty = input.quantity ?? prof.labelsPerRoll ?? prof.rollLengthMm ?? 1000;
    const id = newId("rol");
    const n =
      this.db.select().from(schema.mediaRolls).where(eq(schema.mediaRolls.profileId, prof.id)).all().length +
      1;
    this.db
      .insert(schema.mediaRolls)
      .values({
        id,
        profileId: prof.id,
        label: input.label ?? `${prof.name} #${n}`,
        initialQuantity: qty,
        remainingQuantity: qty,
        warnThreshold: input.warnThreshold ?? Math.round(qty * 0.05),
        status: "stock",
        createdAt: nowIso(),
      })
      .run();
    return this.roll(id)!;
  }

  /** PUT /printers/{id}/roll (spec 6.3): load an existing or a new roll; the previous roll goes to stock/empty. */
  loadRoll(
    printerId: string,
    input: {
      rollId?: string;
      newRoll?: { profileId: string; label?: string; quantity?: number; warnThreshold?: number };
      previousRollState?: "stock" | "empty";
    },
  ) {
    const rollId = input.rollId ?? (input.newRoll ? this.createRoll(input.newRoll).id : undefined);
    if (!rollId) throw new AppError(400, "validation_failed", "rollId oder newRoll erforderlich");
    const roll = this.roll(rollId);
    if (!roll) throw notFound("Rolle");
    if (roll.status === "loaded" && roll.printerId !== printerId)
      throw new AppError(409, "roll_loaded_elsewhere", "Rolle ist in einem anderen Drucker eingelegt");
    const now = nowIso();
    this.db.transaction((tx) => {
      const printer = tx.select().from(schema.printers).where(eq(schema.printers.id, printerId)).get();
      if (!printer) throw notFound("Drucker");
      if (printer.loadedRollId && printer.loadedRollId !== rollId) {
        const prev = tx
          .select()
          .from(schema.mediaRolls)
          .where(eq(schema.mediaRolls.id, printer.loadedRollId))
          .get();
        const empty = input.previousRollState === "empty" || (prev && prev.remainingQuantity <= 0);
        tx.update(schema.mediaRolls)
          .set({ status: empty ? "empty" : "stock", printerId: null, emptiedAt: empty ? now : null })
          .where(eq(schema.mediaRolls.id, printer.loadedRollId))
          .run();
      }
      tx.update(schema.mediaRolls)
        .set({ status: "loaded", printerId, loadedAt: now, emptiedAt: null })
        .where(eq(schema.mediaRolls.id, rollId))
        .run();
      tx.update(schema.printers)
        .set({ loadedRollId: rollId, updatedAt: now })
        .where(eq(schema.printers.id, printerId))
        .run();
    });
    return this.roll(rollId)!;
  }

  unloadRoll(printerId: string, state: "stock" | "empty" = "stock") {
    const printer = this.db.select().from(schema.printers).where(eq(schema.printers.id, printerId)).get();
    if (!printer?.loadedRollId) return;
    const now = nowIso();
    this.db.transaction((tx) => {
      tx.update(schema.mediaRolls)
        .set({ status: state, printerId: null, emptiedAt: state === "empty" ? now : null })
        .where(eq(schema.mediaRolls.id, printer.loadedRollId!))
        .run();
      tx.update(schema.printers)
        .set({ loadedRollId: null, updatedAt: now })
        .where(eq(schema.printers.id, printerId))
        .run();
    });
  }

  /** Decrements stock (inside the ledger transaction); emits media.low / media.empty when crossing thresholds. */
  consume(tx: Pick<Db, "select" | "update">, rollId: string, amount: number): (() => void) | null {
    const r = tx.select().from(schema.mediaRolls).where(eq(schema.mediaRolls.id, rollId)).get();
    if (!r) return null;
    const next = r.remainingQuantity - amount;
    tx.update(schema.mediaRolls)
      .set({ remainingQuantity: next })
      .where(eq(schema.mediaRolls.id, rollId))
      .run();
    if (r.remainingQuantity > 0 && next <= 0)
      return () => this.bus.emit("media.empty", { rollId, printerId: r.printerId, remaining: next });
    if (r.remainingQuantity >= r.warnThreshold && next < r.warnThreshold)
      return () => this.bus.emit("media.low", { rollId, printerId: r.printerId, remaining: next });
    return null;
  }
}
