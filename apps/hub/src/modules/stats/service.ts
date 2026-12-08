// Statistics over the ledger (spec 5.5, 6 "Statistik", 10.8): everything is computed by SQL from `ledger`, never from a
// separate counter. Days are calendar days in the hub's time zone (D-173): SQL groups by UTC hour, the hours are
// then mapped to local days, so DST changes are handled without a per-row conversion.
import type Database from "better-sqlite3";
import { badRequest } from "../../lib/errors.ts";

export type BreakdownBy = "printer" | "template" | "roll" | "user" | "apiKey" | "source";
const COLUMN: Record<BreakdownBy, string> = {
  printer: "printer_id",
  template: "template_id",
  roll: "media_roll_id",
  user: "user_id",
  apiKey: "api_key_id",
  source: "source",
};
const DAY_MS = 86_400_000;
const MAX_DAYS = 3660;

/** Offset of `tz` from UTC at instant `ms`, in ms (positive east of Greenwich). */
function tzOffset(ms: number, tz: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return asUtc - Math.floor(ms / 1000) * 1000;
}
/** Local calendar date (YYYY-MM-DD) of an instant in `tz`. */
export function localDate(ms: number, tz: string): string {
  return new Date(ms + tzOffset(ms, tz)).toISOString().slice(0, 10);
}
/** UTC instant of local midnight of `date` (YYYY-MM-DD) in `tz`. */
export function localMidnight(date: string, tz: string): number {
  const guess = Date.parse(`${date}T00:00:00Z`);
  let t = guess - tzOffset(guess, tz);
  t = guess - tzOffset(t, tz);
  return t;
}
function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export interface Period {
  /** first day, inclusive (local date) */
  from: string;
  /** last day, inclusive (local date) */
  to: string;
  fromIso: string;
  toIso: string;
  days: string[];
}

export class StatsService {
  private sqlite: Database.Database;
  private tz: () => string;
  constructor(sqlite: Database.Database, timeZone: () => string) {
    this.sqlite = sqlite;
    this.tz = timeZone;
  }

  /** `from`/`to` are local dates (inclusive); default: the last 30 days including today. */
  period(from?: string, to?: string, now = Date.now()): Period {
    const tz = this.tz();
    const re = /^\d{4}-\d{2}-\d{2}$/;
    if ((from && !re.test(from)) || (to && !re.test(to))) throw badRequest("invalid_period", "from/to must be dates (YYYY-MM-DD)");
    const end = to ?? localDate(now, tz);
    const start = from ?? addDays(end, -29);
    if (start > end) throw badRequest("invalid_period", "from is after to");
    const days: string[] = [];
    for (let d = start; d <= end; d = addDays(d, 1)) {
      days.push(d);
      if (days.length > MAX_DAYS) throw badRequest("invalid_period", `period longer than ${MAX_DAYS} days`);
    }
    return { from: start, to: end, fromIso: new Date(localMidnight(start, tz)).toISOString(), toIso: new Date(localMidnight(addDays(end, 1), tz)).toISOString(), days };
  }

  summary(from?: string, to?: string) {
    const p = this.period(from, to);
    const tz = this.tz();
    const rows = this.sqlite
      .prepare(
        `SELECT substr(at, 1, 13) AS h, sum(outcome = 'printed') AS printed, sum(outcome = 'unknown') AS unknown
           FROM ledger WHERE at >= ? AND at < ? GROUP BY h`,
      )
      .all(p.fromIso, p.toIso) as { h: string; printed: number; unknown: number }[];
    const perDay = new Map(p.days.map((d) => [d, { date: d, printed: 0, unknown: 0 }]));
    for (const r of rows) {
      const day = perDay.get(localDate(Date.parse(`${r.h}:00:00Z`), tz));
      if (!day) continue;
      day.printed += r.printed;
      day.unknown += r.unknown;
    }
    const days = [...perDay.values()];
    const printed = days.reduce((s, d) => s + d.printed, 0);
    const unknown = days.reduce((s, d) => s + d.unknown, 0);
    return {
      from: p.from,
      to: p.to,
      timeZone: tz,
      total: printed + unknown,
      printed,
      unknown,
      avgPerDay: Math.round(((printed + unknown) / p.days.length) * 10) / 10,
      perDay: days,
    };
  }

  breakdown(by: BreakdownBy, from?: string, to?: string) {
    const p = this.period(from, to);
    const col = COLUMN[by];
    const rows = this.sqlite
      .prepare(
        `SELECT ${col} AS key, sum(outcome = 'printed') AS printed, sum(outcome = 'unknown') AS unknown
           FROM ledger WHERE at >= ? AND at < ? GROUP BY ${col} ORDER BY count(*) DESC`,
      )
      .all(p.fromIso, p.toIso) as { key: string | null; printed: number; unknown: number }[];
    const names = this.names(by);
    return {
      from: p.from,
      to: p.to,
      by,
      items: rows.map((r) => ({
        key: r.key,
        name: r.key === null ? null : (names.get(r.key) ?? r.key),
        printed: r.printed,
        unknown: r.unknown,
        total: r.printed + r.unknown,
      })),
    };
  }

  private names(by: BreakdownBy): Map<string, string> {
    const q: Partial<Record<BreakdownBy, string>> = {
      printer: "SELECT id, name FROM printers",
      template: "SELECT id, name FROM templates",
      roll: "SELECT id, label AS name FROM media_rolls",
      user: "SELECT id, coalesce(display_name, username) AS name FROM users",
      apiKey: "SELECT id, name FROM api_keys",
    };
    const sql = q[by];
    if (!sql) return new Map();
    return new Map((this.sqlite.prepare(sql).all() as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  }

  /**
   * Stock and forecast (spec 10.8 "leer in ~N Tagen"): consumption per day of each loaded roll over the last
   * `windowDays` (or since it was loaded, if later; at least one day); unit is labels, or mm for endless media.
   */
  rolls(windowDays = 14, now = Date.now()) {
    const rolls = this.sqlite
      .prepare(
        `SELECT r.id, r.label, r.status, r.printer_id AS printerId, r.remaining_quantity AS remaining,
                r.initial_quantity AS initial, r.warn_threshold AS warnThreshold, r.loaded_at AS loadedAt,
                p.id AS profileId, p.name AS profileName, p.length_mm AS lengthMm, pr.name AS printerName
           FROM media_rolls r JOIN media_profiles p ON p.id = r.profile_id
           LEFT JOIN printers pr ON pr.id = r.printer_id
          WHERE r.status IN ('loaded', 'stock')
          ORDER BY r.status, r.label`,
      )
      .all() as {
      id: string;
      label: string;
      status: "loaded" | "stock";
      printerId: string | null;
      remaining: number;
      initial: number;
      warnThreshold: number;
      loadedAt: string | null;
      profileId: string;
      profileName: string;
      lengthMm: number | null;
      printerName: string | null;
    }[];
    const used = this.sqlite.prepare(
      `SELECT count(*) AS n, coalesce(sum(length_mm), 0) AS mm FROM ledger WHERE media_roll_id = ? AND at >= ?`,
    );
    const windowStart = now - windowDays * DAY_MS;
    const loaded = rolls.filter((r) => r.status === "loaded").map((r) => {
      const unit = r.lengthMm === null ? "mm" : "labels";
      const since = Math.max(windowStart, r.loadedAt ? Date.parse(r.loadedAt) : windowStart);
      const span = Math.max(1, (now - since) / DAY_MS);
      const u = used.get(r.id, new Date(since).toISOString()) as { n: number; mm: number };
      const perDay = Math.round(((unit === "mm" ? u.mm : u.n) / span) * 10) / 10;
      return {
        id: r.id,
        label: r.label,
        printerId: r.printerId,
        printerName: r.printerName,
        profileId: r.profileId,
        profileName: r.profileName,
        unit,
        remaining: r.remaining,
        initial: r.initial,
        warnThreshold: r.warnThreshold,
        perDay,
        emptyInDays: perDay > 0 ? Math.max(0, Math.floor(r.remaining / perDay)) : null,
      };
    });
    const stock = new Map<string, { profileId: string; profileName: string; rolls: number; quantity: number; unit: string }>();
    for (const r of rolls.filter((x) => x.status === "stock")) {
      const s = stock.get(r.profileId) ?? { profileId: r.profileId, profileName: r.profileName, rolls: 0, quantity: 0, unit: r.lengthMm === null ? "mm" : "labels" };
      s.rolls += 1;
      s.quantity += r.remaining;
      stock.set(r.profileId, s);
    }
    return { windowDays, loaded, stock: [...stock.values()] };
  }
}
