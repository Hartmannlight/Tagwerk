// Series (spec 10.2 item 7, QP-08): range (prefix, start, end, step, digits) or a pasted table (TSV from Excel or
// CSV; first row may be a header) mapped to fields → records.

export interface RangeSpec {
  prefix: string;
  start: number;
  end: number;
  step: number;
  digits: number;
  suffix?: string;
}

export const MAX_SERIES = 1000;

export function rangeValues(r: RangeSpec): string[] {
  const out: string[] = [];
  if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || !r.step) return out;
  const step = Math.abs(r.step) * (r.end >= r.start ? 1 : -1);
  for (let v = r.start; step > 0 ? v <= r.end : v >= r.end; v += step) {
    const neg = v < 0;
    out.push(`${r.prefix}${neg ? "-" : ""}${String(Math.abs(v)).padStart(r.digits, "0")}${r.suffix ?? ""}`);
    if (out.length > MAX_SERIES) break;
  }
  return out;
}

/** Splits pasted text into rows/cells: tab-separated if any tab occurs, else CSV (`,` or `;`, quotes). */
export function parseTable(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!lines.trim()) return [];
  if (lines.includes("\t")) return lines.split("\n").map((l) => l.split("\t").map((c) => c.trim()));
  const sep = (lines.split("\n")[0]!.match(/;/g)?.length ?? 0) > (lines.split("\n")[0]!.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i]!;
    if (q) {
      if (c === '"' && lines[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"' && cell === "") q = true;
    else if (c === sep) {
      row.push(cell.trim());
      cell = "";
    } else if (c === "\n") {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell.trim());
  rows.push(row);
  return rows;
}

/** A first row counts as header when it names at least one field (key or label), case-insensitive. */
export function detectHeader(rows: string[][], fields: { key: string; label: string }[]): boolean {
  const first = rows[0];
  if (!first || rows.length < 2) return false;
  const names = new Set(fields.flatMap((f) => [f.key.toLowerCase(), f.label.toLowerCase()]));
  return first.some((c) => names.has(c.toLowerCase()));
}

/** Column index per field: by header name, else by position. */
export function autoMapping(rows: string[][], header: boolean, fields: { key: string; label: string }[]): Record<string, number | null> {
  const map: Record<string, number | null> = {};
  const head = header ? rows[0]!.map((c) => c.toLowerCase()) : [];
  fields.forEach((f, i) => {
    const byName = head.findIndex((c) => c === f.key.toLowerCase() || c === f.label.toLowerCase());
    map[f.key] = byName >= 0 ? byName : !header && i < (rows[0]?.length ?? 0) ? i : null;
  });
  return map;
}

export function tableRecords(rows: string[][], header: boolean, mapping: Record<string, number | null>, base: Record<string, unknown> = {}): Record<string, unknown>[] {
  return rows.slice(header ? 1 : 0, (header ? 1 : 0) + MAX_SERIES).map((r) => {
    const rec: Record<string, unknown> = { ...base };
    for (const [k, idx] of Object.entries(mapping)) if (idx !== null && r[idx] !== undefined && r[idx] !== "") rec[k] = r[idx];
    return rec;
  });
}
