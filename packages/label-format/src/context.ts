// Value lookup for bindings and conditions: builtins first, then fields (spec 3.5).
import { Instant, stringify, type EvalContext } from "./bindings.ts";
import type { Builtins, Condition, FieldDef, LabelDocument, Locale } from "./types.ts";

export interface DataScope {
  locale: Locale;
  timeZone: string;
  builtins: Builtins;
  fields: FieldDef[];
  data: Record<string, unknown>;
  /** resolved label size for size conditions */
  labelWidthMm: number;
  labelHeightMm: number;
}

/** D-171: context inside one element of a repeat frame – `item.<key>` and `repeat.index|count`, everything else from outside. */
export function itemEvalContext(outer: EvalContext, item: Record<string, unknown>, index: number, count: number, itemFields: FieldDef[] = []): EvalContext {
  const defaults = new Map(itemFields.filter((f) => f.default !== undefined).map((f) => [f.key, f.default]));
  return {
    locale: outer.locale,
    timeZone: outer.timeZone,
    lookup(path) {
      const [root, sub] = path;
      if (root === "item") {
        if (sub === undefined) return undefined;
        return Object.prototype.hasOwnProperty.call(item, sub) ? item[sub] : defaults.get(sub);
      }
      if (root === "repeat") return sub === "index" ? index : sub === "count" ? count : undefined;
      return outer.lookup(path);
    },
  };
}

export function makeEvalContext(scope: DataScope): EvalContext {
  const fieldMap = new Map(scope.fields.map((f) => [f.key, f]));
  return {
    locale: scope.locale,
    timeZone: scope.timeZone,
    lookup(path) {
      const [root, sub] = path;
      const b = scope.builtins;
      switch (root) {
        case "now":
          return new Instant(b.now, false);
        case "today":
          return new Instant(todayIn(b.now, scope.timeZone), true);
        case "copy":
          return b.copy?.[sub as "index" | "count"] ?? 1;
        case "record":
          return b.record?.[sub as "index" | "count"] ?? 1;
        case "page":
          return b.page ? (b.page as Record<string, unknown>)[sub!] : sub === "name" ? "" : 1;
        case "counter":
          return b.counter?.[sub!] ?? "";
        case "printer":
          return b.printer?.name ?? "";
        case "media":
          return b.media?.name ?? "";
        case "user":
          return b.user?.name ?? "";
        case "job":
          return b.job?.id ?? "";
      }
      if (root === undefined) return undefined;
      if (Object.prototype.hasOwnProperty.call(scope.data, root)) return scope.data[root];
      const f = fieldMap.get(root);
      if (f && f.default !== undefined) return f.default;
      return undefined;
    },
  };
}

export function todayIn(iso: string, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return fmt.format(new Date(iso));
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

export function evaluateCondition(c: Condition, scope: DataScope, ctx: EvalContext = makeEvalContext(scope)): boolean {
  if ("all" in c) return c.all.every((x) => evaluateCondition(x, scope, ctx));
  if ("any" in c) return c.any.some((x) => evaluateCondition(x, scope, ctx));
  if ("not" in c) return !evaluateCondition(c.not, scope, ctx);
  if ("field" in c) {
    const v = ctx.lookup(c.field.split("."));
    switch (c.op) {
      case "empty":
        return isEmpty(v);
      case "notEmpty":
        return !isEmpty(v);
      case "truthy":
        return !isEmpty(v) && v !== false && v !== 0 && v !== "0" && v !== "false" && v !== "nein" && v !== "no";
      case "eq":
      case "neq": {
        const a = typeof c.value === "string" ? stringify(v, ctx) : v;
        const eq = typeof c.value === "number" ? Number(a) === c.value : a === c.value;
        return c.op === "eq" ? eq : !eq;
      }
    }
  }
  const inR = (v: number, r?: { min?: number; max?: number }) => !r || ((r.min === undefined || v >= r.min) && (r.max === undefined || v <= r.max));
  return inR(scope.labelWidthMm, c.labelWidthMm) && inR(scope.labelHeightMm, c.labelHeightMm);
}

export function sampleData(doc: LabelDocument): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of doc.fields) {
    if (f.sample !== undefined) out[f.key] = f.sample;
    else if (f.default !== undefined) out[f.key] = f.default;
    else if (f.type === "list") {
      // D-171: two example elements so a repeat frame shows its rhythm in the designer
      out[f.key] = [1, 2].map((i) =>
        Object.fromEntries((f.itemFields ?? []).map((it) => [it.key, it.sample ?? it.default ?? `${it.label} ${i}`])),
      );
    }
  }
  return out;
}
