// Binding engine (spec 3.5): grammar, path resolution, filters.
import type { Diagnostic, Locale } from "./types.ts";

export type Arg = string | number;
export interface FilterCall {
  name: string;
  args: Arg[];
}
export interface Expr {
  path: string[];
  filters: FilterCall[];
  source: string;
}
export type Segment = { kind: "literal"; text: string } | { kind: "expr"; expr: Expr };

export class BindingError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const IDENT_START = /[A-Za-z_]/;
const IDENT = /[A-Za-z0-9_]/;

export const FILTERS = [
  "upper",
  "lower",
  "title",
  "trim",
  "default",
  "truncate",
  "pad",
  "slice",
  "replace",
  "prefix",
  "suffix",
  "date",
  "number",
  "json",
] as const;

export const BUILTIN_ROOTS = ["now", "today", "copy", "record", "page", "counter", "printer", "media", "user", "job"] as const;

/** Parses a template string into literal and expression segments. Throws BindingError on syntax errors. */
export function parseTemplate(input: string): Segment[] {
  const out: Segment[] = [];
  let lit = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] === "\\" && input.startsWith("{{", i + 1)) {
      lit += "{{";
      i += 3;
      continue;
    }
    if (input.startsWith("{{", i)) {
      const end = findClose(input, i + 2);
      if (end < 0) throw new BindingError("binding_syntax", `Nicht geschlossene Bindung ab Position ${i}`);
      if (lit) out.push({ kind: "literal", text: lit });
      lit = "";
      out.push({ kind: "expr", expr: parseExpr(input.slice(i + 2, end)) });
      i = end + 2;
      continue;
    }
    lit += input[i];
    i++;
  }
  if (lit) out.push({ kind: "literal", text: lit });
  return out;
}

function findClose(s: string, from: number): number {
  let inStr = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "}" && s[i + 1] === "}") return i;
  }
  return -1;
}

export function parseExpr(src: string): Expr {
  let i = 0;
  const err = (msg: string) => new BindingError("binding_syntax", `${msg} in "{{${src}}}"`);
  const ws = () => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const ident = (): string => {
    if (i >= src.length || !IDENT_START.test(src[i]!)) throw err("Bezeichner erwartet");
    const s = i;
    while (i < src.length && IDENT.test(src[i]!)) i++;
    return src.slice(s, i);
  };
  const arg = (): Arg => {
    if (src[i] === '"') {
      i++;
      let s = "";
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") {
          i++;
          if (i >= src.length) throw err("Unvollständige Escape-Sequenz");
        }
        s += src[i];
        i++;
      }
      if (src[i] !== '"') throw err("Nicht geschlossener String");
      i++;
      return s;
    }
    const m = /^-?\d+(\.\d+)?/.exec(src.slice(i));
    if (!m) throw err("String oder Zahl erwartet");
    i += m[0].length;
    return Number(m[0]);
  };
  ws();
  const path = [ident()];
  while (src[i] === ".") {
    i++;
    path.push(ident());
  }
  ws();
  const filters: FilterCall[] = [];
  while (src[i] === "|") {
    i++;
    ws();
    const name = ident();
    const args: Arg[] = [];
    if (src[i] === "(") {
      i++;
      ws();
      args.push(arg());
      ws();
      while (src[i] === ",") {
        i++;
        ws();
        args.push(arg());
        ws();
      }
      if (src[i] !== ")") throw err("\")\" erwartet");
      i++;
    }
    filters.push({ name, args });
    ws();
  }
  if (i !== src.length) throw err(`Unerwartetes Zeichen "${src[i]}"`);
  return { path, filters, source: src.trim() };
}

export function hasBindings(s: string): boolean {
  try {
    return parseTemplate(s).some((x) => x.kind === "expr");
  } catch {
    return true;
  }
}

/** Static check of a template against known field keys; returns diagnostics (unknown_reference, unknown_filter, binding_syntax). */
export function checkTemplate(input: string, fieldKeys: Set<string>, where: Partial<Diagnostic> = {}, itemKeys?: Set<string>): Diagnostic[] {
  const diags: Diagnostic[] = [];
  let segs: Segment[];
  try {
    segs = parseTemplate(input);
  } catch (e) {
    const be = e as BindingError;
    return [{ severity: "error", code: be.code ?? "binding_syntax", message: be.message, ...where }];
  }
  for (const s of segs) {
    if (s.kind !== "expr") continue;
    const root = s.expr.path[0]!;
    if (!isKnownPath(s.expr.path, fieldKeys, itemKeys)) {
      diags.push({ severity: "error", code: "unknown_reference", message: `Unbekannte Referenz "${s.expr.path.join(".")}"`, ...where, details: { path: s.expr.path.join(".") } });
    }
    void root;
    for (const f of s.expr.filters) {
      if (!(FILTERS as readonly string[]).includes(f.name)) {
        diags.push({ severity: "error", code: "unknown_filter", message: `Unbekannter Filter "${f.name}"`, ...where, details: { filter: f.name } });
      } else {
        const argErr = checkFilterArgs(f);
        if (argErr) diags.push({ severity: "error", code: "invalid_filter_args", message: argErr, ...where, details: { filter: f.name } });
      }
    }
  }
  return diags;
}

const BUILTIN_PATHS: Record<string, string[] | "any" | null> = {
  now: null,
  today: null,
  copy: ["index", "count"],
  record: ["index", "count"],
  page: ["index", "count", "name"],
  counter: "any",
  printer: ["name"],
  media: ["name"],
  user: ["name"],
  job: ["id"],
};

/** itemKeys: inside a repeat frame (D-171) the element's field keys – then `item.<key>` and `repeat.index|count` exist. */
export function isKnownPath(path: string[], fieldKeys: Set<string>, itemKeys?: Set<string>): boolean {
  const root = path[0]!;
  if (itemKeys && root === "item") return path.length === 2 && itemKeys.has(path[1]!);
  if (itemKeys && root === "repeat") return path.length === 2 && (path[1] === "index" || path[1] === "count");
  if (root in BUILTIN_PATHS) {
    const sub = BUILTIN_PATHS[root];
    if (sub === null) return path.length === 1;
    if (sub === "any") return path.length === 2;
    return path.length === 2 && sub.includes(path[1]!);
  }
  if (fieldKeys.has(root)) return path.length === 1;
  return false;
}

function checkFilterArgs(f: FilterCall): string | null {
  const n = f.args.length;
  const types = f.args.map((a) => typeof a);
  const bad = (msg: string) => `Filter ${f.name}: ${msg}`;
  switch (f.name) {
    case "upper":
    case "lower":
    case "title":
    case "trim":
    case "json":
      return n === 0 ? null : bad("keine Argumente erwartet");
    case "default":
    case "prefix":
    case "suffix":
      return n === 1 && types[0] === "string" ? null : bad("ein String-Argument erwartet");
    case "truncate":
      return (n === 1 || n === 2) && types[0] === "number" && (n === 1 || types[1] === "string") ? null : bad("truncate(n) oder truncate(n, \"…\")");
    case "pad":
      return (n === 1 || n === 2) && types[0] === "number" && (n === 1 || types[1] === "string") ? null : bad("pad(n) oder pad(n, \"0\")");
    case "slice":
      return (n === 1 || n === 2) && types.every((t) => t === "number") ? null : bad("slice(a) oder slice(a, b)");
    case "replace":
      return n === 2 && types.every((t) => t === "string") ? null : bad("replace(\"a\", \"b\")");
    case "date":
      return n === 1 && types[0] === "string" ? null : bad("date(\"Format\")");
    case "number":
      return n === 1 && types[0] === "number" ? null : bad("number(d)");
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Evaluation

/** A point in time with an optional "date only" marker; default formatting applies the hub time zone. */
export class Instant {
  iso: string;
  dateOnly: boolean;
  constructor(iso: string, dateOnly = false) {
    this.iso = iso;
    this.dateOnly = dateOnly;
  }
}

export interface EvalContext {
  locale: Locale;
  timeZone: string;
  /** Resolves a path (builtins already merged in). Returns undefined for missing values. */
  lookup(path: string[]): unknown;
}

export function evaluateTemplate(input: string, ctx: EvalContext): string {
  const segs = parseTemplate(input);
  let out = "";
  for (const s of segs) out += s.kind === "literal" ? s.text : evaluateExpr(s.expr, ctx);
  return out;
}

export function evaluateExpr(expr: Expr, ctx: EvalContext): string {
  let value: unknown = ctx.lookup(expr.path);
  for (const f of expr.filters) value = applyFilter(f, value, ctx);
  return stringify(value, ctx);
}

/** Returns the raw value of a single-expression template (e.g. "{{logo}}"), else undefined. */
export function evaluateRaw(input: string, ctx: EvalContext): unknown {
  const segs = parseTemplate(input.trim());
  if (segs.length === 1 && segs[0]!.kind === "expr" && segs[0]!.expr.filters.length === 0) return ctx.lookup(segs[0]!.expr.path);
  return evaluateTemplate(input, ctx);
}

export function stringify(v: unknown, ctx: { locale: Locale; timeZone: string }): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return ctx.locale === "de" ? (v ? "ja" : "nein") : v ? "yes" : "no";
  if (v instanceof Instant) return formatDate(v, v.dateOnly ? "YYYY-MM-DD" : "YYYY-MM-DD HH:mm", ctx.locale, ctx.timeZone);
  if (Array.isArray(v)) return v.map((x) => stringify(x, ctx)).join(", ");
  return JSON.stringify(v);
}

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;
export function graphemes(s: string): string[] {
  if (segmenter) return Array.from(segmenter.segment(s), (x) => x.segment);
  return Array.from(s);
}

function applyFilter(f: FilterCall, v: unknown, ctx: EvalContext): unknown {
  const a = f.args;
  const str = () => stringify(v, ctx);
  switch (f.name) {
    case "upper":
      return str().toLocaleUpperCase(ctx.locale);
    case "lower":
      return str().toLocaleLowerCase(ctx.locale);
    case "title":
      return str().replace(/(^|[\s\-/(])(\p{L})/gu, (_m, p: string, c: string) => p + c.toLocaleUpperCase(ctx.locale));
    case "trim":
      return str().trim();
    case "default":
      return str() === "" ? String(a[0]) : v;
    case "truncate": {
      const g = graphemes(str());
      const n = Number(a[0]);
      if (g.length <= n) return g.join("");
      const ell = a.length > 1 ? String(a[1]) : "";
      const keep = Math.max(0, n - graphemes(ell).length);
      return g.slice(0, keep).join("") + ell;
    }
    case "pad": {
      const s = str();
      const n = Number(a[0]);
      const ch = a.length > 1 ? String(a[1]) : " ";
      const len = graphemes(s).length;
      if (len >= n || ch === "") return s;
      return ch.repeat(Math.ceil((n - len) / graphemes(ch).length)).slice(0, n - len) + s;
    }
    case "slice": {
      const g = graphemes(str());
      return g.slice(Number(a[0]), a.length > 1 ? Number(a[1]) : undefined).join("");
    }
    case "replace":
      return str().split(String(a[0])).join(String(a[1]));
    case "prefix": {
      const s = str();
      return s === "" ? s : String(a[0]) + s;
    }
    case "suffix": {
      const s = str();
      return s === "" ? s : s + String(a[0]);
    }
    case "date": {
      const inst = toInstant(v);
      if (!inst) return str();
      return formatDate(inst, String(a[0]), ctx.locale, ctx.timeZone);
    }
    case "number": {
      const n = typeof v === "number" ? v : Number(str().replace(",", "."));
      if (str() === "" || !Number.isFinite(n)) return str();
      return formatNumber(n, Number(a[0]), ctx.locale);
    }
    case "json":
      return JSON.stringify(v === undefined ? "" : v instanceof Instant ? v.iso : v);
  }
  throw new BindingError("unknown_filter", `Unbekannter Filter "${f.name}"`);
}

function toInstant(v: unknown): Instant | null {
  if (v instanceof Instant) return v;
  if (typeof v !== "string" || v.trim() === "") return null;
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Instant(s, true);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s) && !Number.isNaN(Date.parse(s))) return new Instant(s, false);
  return null;
}

const MONTHS: Record<Locale, string[]> = {
  de: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};
const MONTHS_SHORT: Record<Locale, string[]> = {
  de: ["Jan.", "Feb.", "März", "Apr.", "Mai", "Juni", "Juli", "Aug.", "Sept.", "Okt.", "Nov.", "Dez."],
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
};
const DAYS: Record<Locale, string[]> = {
  de: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
};
const DAYS_SHORT: Record<Locale, string[]> = {
  de: ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"],
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
};

interface Parts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
  wd: number;
}

function partsOf(inst: Instant, timeZone: string): Parts {
  if (inst.dateOnly) {
    const [y, mo, d] = inst.iso.split("-").map(Number) as [number, number, number];
    const wd = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
    return { y, mo, d, h: 0, mi: 0, s: 0, wd };
  }
  const date = new Date(inst.iso);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  });
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) if (part.type !== "literal") p[part.type] = Number(part.value);
  const y = p.year!;
  const mo = p.month!;
  const d = p.day!;
  return { y, mo, d, h: p.hour! % 24, mi: p.minute!, s: p.second!, wd: new Date(Date.UTC(y, mo - 1, d)).getUTCDay() };
}

export function formatDate(inst: Instant, format: string, locale: Locale, timeZone: string): string {
  const p = partsOf(inst, timeZone);
  const two = (n: number) => String(n).padStart(2, "0");
  const tokens: [string, () => string][] = [
    ["YYYY", () => String(p.y).padStart(4, "0")],
    ["YY", () => two(p.y % 100)],
    ["MMMM", () => MONTHS[locale][p.mo - 1]!],
    ["MMM", () => MONTHS_SHORT[locale][p.mo - 1]!],
    ["MM", () => two(p.mo)],
    ["M", () => String(p.mo)],
    ["DD", () => two(p.d)],
    ["D", () => String(p.d)],
    ["dddd", () => DAYS[locale][p.wd]!],
    ["ddd", () => DAYS_SHORT[locale][p.wd]!],
    ["HH", () => two(p.h)],
    ["H", () => String(p.h)],
    ["mm", () => two(p.mi)],
    ["ss", () => two(p.s)],
  ];
  let out = "";
  let i = 0;
  outer: while (i < format.length) {
    for (const [tok, fn] of tokens) {
      if (format.startsWith(tok, i)) {
        out += fn();
        i += tok.length;
        continue outer;
      }
    }
    out += format[i];
    i++;
  }
  return out;
}

/** Locale number formatting, implemented by hand for determinism across engines. */
export function formatNumber(n: number, decimals: number, locale: Locale): string {
  const d = Math.max(0, Math.min(10, Math.trunc(decimals)));
  const fixed = Math.abs(n).toFixed(d);
  const [int, frac] = fixed.split(".") as [string, string | undefined];
  const group = locale === "de" ? "." : ",";
  const dec = locale === "de" ? "," : ".";
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  const neg = n < 0 && Number(fixed) !== 0;
  return (neg ? "-" : "") + grouped + (frac ? dec + frac : "");
}
