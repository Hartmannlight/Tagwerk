// Named counters (spec 5.5): values are reserved per label inside the job transaction; gaps are allowed.
import { eq } from "drizzle-orm";
import type { LabelDocument } from "@tagwerk/label-format";
import { schema, type Db } from "../../db/index.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { nowIso } from "../../lib/ids.ts";

export const COUNTER_NAME = /^[a-z][a-z0-9_]{0,31}$/;

export type Counter = typeof schema.counters.$inferSelect;

/** All `counter.<name>` references of a document (bindings anywhere in the JSON). */
export function counterRefs(doc: LabelDocument): string[] {
  const names = new Set<string>();
  const json = JSON.stringify(doc);
  for (const m of json.matchAll(/\{\{[^}]*?\bcounter\.([a-z][a-z0-9_]{0,31})/g)) names.add(m[1]!);
  return [...names].sort();
}

export function formatCounter(c: Pick<Counter, "prefix" | "pad">, value: number): string {
  return c.prefix + String(value).padStart(c.pad, "0");
}

export class CounterService {
  private db: Db;
  constructor(db: Db) {
    this.db = db;
  }
  list() {
    return this.db.select().from(schema.counters).all();
  }
  get(name: string) {
    return this.db.select().from(schema.counters).where(eq(schema.counters.name, name)).get();
  }
  ensure(name: string) {
    if (!COUNTER_NAME.test(name))
      throw new AppError(400, "validation_failed", `Ungültiger Zählername "${name}"`);
    if (!this.get(name)) this.db.insert(schema.counters).values({ name, updatedAt: nowIso() }).run();
  }
  create(input: { name: string; value?: number; step?: number; prefix?: string; pad?: number }) {
    if (!COUNTER_NAME.test(input.name))
      throw new AppError(400, "validation_failed", "Name: a–z, 0–9, _ (max. 32)");
    if (this.get(input.name)) throw new AppError(409, "counter_exists", "Zähler existiert bereits");
    this.db
      .insert(schema.counters)
      .values({
        name: input.name,
        value: input.value ?? 0,
        step: input.step ?? 1,
        prefix: input.prefix ?? "",
        pad: input.pad ?? 0,
        updatedAt: nowIso(),
      })
      .run();
    return this.get(input.name)!;
  }
  patch(name: string, p: { value?: number; step?: number; prefix?: string; pad?: number }) {
    if (!this.get(name)) throw notFound("Zähler");
    this.db
      .update(schema.counters)
      .set({ ...p, updatedAt: nowIso() })
      .where(eq(schema.counters.name, name))
      .run();
    return this.get(name)!;
  }
  remove(name: string) {
    this.db.delete(schema.counters).where(eq(schema.counters.name, name)).run();
  }

  /**
   * Reserves `labels` consecutive values for every counter (must run inside the job transaction).
   * Missing counters are created at 0 (D-decision: inline documents may reference new counters).
   * Returns per label a map name → formatted value.
   */
  allocate(
    tx: Pick<Db, "select" | "insert" | "update">,
    names: string[],
    labels: number,
  ): Record<string, string>[] {
    const out: Record<string, string>[] = Array.from({ length: labels }, () => ({}));
    for (const name of names) {
      let c = tx.select().from(schema.counters).where(eq(schema.counters.name, name)).get();
      if (!c) {
        tx.insert(schema.counters).values({ name, updatedAt: nowIso() }).run();
        c = tx.select().from(schema.counters).where(eq(schema.counters.name, name)).get()!;
      }
      let v = c.value;
      for (let i = 0; i < labels; i++) {
        v += c.step;
        out[i]![name] = formatCounter(c, v);
      }
      tx.update(schema.counters)
        .set({ value: v, updatedAt: nowIso() })
        .where(eq(schema.counters.name, name))
        .run();
    }
    return out;
  }
}
