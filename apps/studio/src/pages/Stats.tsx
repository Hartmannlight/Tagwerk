// Statistik (spec 10.8): period, key figures, labels per day, breakdowns, roll forecast, CSV export.
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Download } from "lucide-react";
import i18n from "../lib/i18n.ts";
import { get } from "../lib/api.ts";
import { Button, Select } from "../components/ui.tsx";

type By = "printer" | "template" | "roll" | "user" | "apiKey" | "source";
interface Summary {
  from: string;
  to: string;
  timeZone: string;
  total: number;
  printed: number;
  unknown: number;
  avgPerDay: number;
  perDay: { date: string; printed: number; unknown: number }[];
}
interface Breakdown {
  items: { key: string | null; name: string | null; printed: number; unknown: number; total: number }[];
}
interface Rolls {
  windowDays: number;
  loaded: { id: string; label: string; printerName: string | null; profileName: string; unit: "labels" | "mm"; remaining: number; perDay: number; emptyInDays: number | null; warnThreshold: number }[];
  stock: { profileId: string; profileName: string; rolls: number; quantity: number; unit: "labels" | "mm" }[];
}

const strings = (de: boolean) => ({
  title: de ? "Statistik" : "Statistics",
  period: de ? "Zeitraum" : "Period",
  p7: de ? "7 Tage" : "7 days",
  p30: de ? "30 Tage" : "30 days",
  p90: de ? "90 Tage" : "90 days",
  p365: de ? "12 Monate" : "12 months",
  custom: de ? "Eigener" : "Custom",
  total: de ? "Etiketten gesamt" : "Labels total",
  unknown: de ? "Unklar" : "Unknown",
  avg: de ? "Ø pro Tag" : "Avg per day",
  perDay: de ? "Etiketten je Tag" : "Labels per day",
  printed: de ? "Gedruckt" : "Printed",
  breakdown: de ? "Aufschlüsselung" : "Breakdown",
  by_printer: de ? "Drucker" : "Printer",
  by_template: de ? "Vorlage" : "Template",
  by_roll: de ? "Rolle" : "Roll",
  by_user: de ? "Benutzer" : "User",
  by_apiKey: de ? "API-Schlüssel" : "API key",
  by_source: de ? "Quelle" : "Source",
  none: de ? "(ohne)" : "(none)",
  empty: de ? "Im Zeitraum wurde nichts gedruckt." : "Nothing was printed in this period.",
  rolls: de ? "Rollen" : "Rolls",
  loaded: de ? "Eingelegt" : "Loaded",
  stock: de ? "Lager" : "In stock",
  remaining: de ? "Rest" : "Left",
  usage: de ? "Verbrauch/Tag" : "Use/day",
  forecast: de ? "Prognose" : "Forecast",
  emptyIn: de ? "leer in ~{{n}} Tagen" : "empty in ~{{n}} days",
  emptyNow: de ? "leer" : "empty",
  noUsage: de ? "kein Verbrauch" : "no usage",
  labels: de ? "Etiketten" : "labels",
  csv: "CSV",
  rollsCount: de ? "{{n}} Rollen" : "{{n}} rolls",
});
for (const lang of ["de", "en"]) i18n.addResourceBundle(lang, "translation", { stats: strings(lang === "de") }, true, false);

function isoDay(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function presetRange(days: number) {
  const to = new Date();
  const from = new Date(to.getTime() - (days - 1) * 86_400_000);
  return { from: isoDay(from), to: isoDay(to) };
}
function downloadCsv(name: string, rows: (string | number | null)[][]) {
  const esc = (v: string | number | null) => {
    const s = v === null ? "" : String(v);
    return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const blob = new Blob([`﻿${rows.map((r) => r.map(esc).join(";")).join("\r\n")}\r\n`], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const fmt = (n: number) => n.toLocaleString(i18n.language);
const qty = (n: number, unit: "labels" | "mm") => (unit === "mm" ? `${fmt(Math.round(n / 10) / 100)} m` : fmt(Math.round(n)));

export function StatsPage() {
  const { t } = useTranslation();
  const [preset, setPreset] = useState("30");
  const [custom, setCustom] = useState(presetRange(30));
  const range = preset === "custom" ? custom : presetRange(Number(preset));
  const [by, setBy] = useState<By>("printer");
  const q = `from=${range.from}&to=${range.to}`;
  const summary = useQuery({ queryKey: ["stats", "summary", q], queryFn: () => get<Summary>(`/stats/summary?${q}`) });
  const breakdown = useQuery({ queryKey: ["stats", "breakdown", by, q], queryFn: () => get<Breakdown>(`/stats/breakdown?by=${by}&${q}`) });
  const rolls = useQuery({ queryKey: ["stats", "rolls"], queryFn: () => get<Rolls>("/stats/rolls") });
  const s = summary.data;

  return (
    <div className="space-y-6" data-testid="stats">
      <div className="flex flex-wrap items-end gap-3">
        <h1 className="mr-auto text-xl font-semibold">{t("stats.title")}</h1>
        <label className="text-sm">
          <span className="mb-1 block text-zinc-500">{t("stats.period")}</span>
          <Select value={preset} onChange={(e) => setPreset(e.target.value)} data-testid="stats-period">
            <option value="7">{t("stats.p7")}</option>
            <option value="30">{t("stats.p30")}</option>
            <option value="90">{t("stats.p90")}</option>
            <option value="365">{t("stats.p365")}</option>
            <option value="custom">{t("stats.custom")}</option>
          </Select>
        </label>
        {preset === "custom" && (
          <>
            <input type="date" className="rounded border border-zinc-300 bg-transparent px-2 py-1.5 text-sm dark:border-zinc-700" value={custom.from} max={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, from: e.target.value }))} />
            <input type="date" className="rounded border border-zinc-300 bg-transparent px-2 py-1.5 text-sm dark:border-zinc-700" value={custom.to} min={custom.from} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, to: e.target.value }))} />
          </>
        )}
        <Button
          disabled={!s}
          onClick={() =>
            s &&
            downloadCsv(`tagwerk-statistik-${s.from}_${s.to}.csv`, [
              ["date", "printed", "unknown"],
              ...s.perDay.map((d) => [d.date, d.printed, d.unknown]),
            ])
          }
        >
          <Download size={16} /> {t("stats.csv")}
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Tile label={t("stats.total")} value={s ? fmt(s.total) : "–"} testid="stats-total" />
        <Tile label={t("stats.unknown")} value={s ? fmt(s.unknown) : "–"} />
        <Tile label={t("stats.avg")} value={s ? fmt(s.avgPerDay) : "–"} />
      </div>

      <section className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
        <h2 className="mb-3 font-medium">{t("stats.perDay")}</h2>
        {s && <DayChart days={s.perDay} />}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
          <div className="mb-3 flex items-center gap-2">
            <h2 className="mr-auto font-medium">{t("stats.breakdown")}</h2>
            <Select value={by} onChange={(e) => setBy(e.target.value as By)} data-testid="stats-by">
              {(["printer", "template", "roll", "user", "apiKey", "source"] as const).map((b) => (
                <option key={b} value={b}>
                  {t(`stats.by_${b}`)}
                </option>
              ))}
            </Select>
            <Button
              variant="ghost"
              disabled={!breakdown.data}
              onClick={() =>
                downloadCsv(`tagwerk-${by}-${range.from}_${range.to}.csv`, [
                  [by, "name", "printed", "unknown", "total"],
                  ...(breakdown.data?.items ?? []).map((x) => [x.key, x.name, x.printed, x.unknown, x.total]),
                ])
              }
            >
              <Download size={16} /> {t("stats.csv")}
            </Button>
          </div>
          <BreakdownTable items={breakdown.data?.items ?? []} />
        </section>

        <section className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
          <h2 className="mb-3 font-medium">{t("stats.rolls")}</h2>
          <table className="w-full text-sm" data-testid="stats-rolls">
            <thead className="text-left text-zinc-500">
              <tr>
                <th className="py-1 font-normal">{t("stats.loaded")}</th>
                <th className="py-1 pl-3 text-right font-normal whitespace-nowrap">{t("stats.remaining")}</th>
                <th className="py-1 pl-3 text-right font-normal whitespace-nowrap">{t("stats.usage")}</th>
                <th className="py-1 pl-3 text-right font-normal whitespace-nowrap">{t("stats.forecast")}</th>
              </tr>
            </thead>
            <tbody>
              {rolls.data?.loaded.map((r) => (
                <tr key={r.id} className="border-t border-zinc-100 dark:border-zinc-800">
                  <td className="py-1.5">
                    <div>{r.printerName ?? "–"}</div>
                    <div className="text-xs text-zinc-500">
                      {r.profileName} · {r.label}
                    </div>
                  </td>
                  <td className="py-1.5 pl-3 text-right tabular-nums">{qty(r.remaining, r.unit)}</td>
                  <td className="py-1.5 pl-3 text-right tabular-nums">{qty(r.perDay, r.unit)}</td>
                  <td className={`py-1.5 pl-3 text-right whitespace-nowrap ${r.emptyInDays !== null && r.emptyInDays <= 7 ? "font-medium text-amber-700 dark:text-amber-400" : ""}`}>
                    {r.remaining <= 0 ? t("stats.emptyNow") : r.emptyInDays === null ? t("stats.noUsage") : t("stats.emptyIn", { n: r.emptyInDays })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!!rolls.data?.stock.length && (
            <>
              <h3 className="mt-4 mb-1 text-sm text-zinc-500">{t("stats.stock")}</h3>
              <ul className="text-sm">
                {rolls.data.stock.map((x) => (
                  <li key={x.profileId} className="flex justify-between border-t border-zinc-100 py-1 dark:border-zinc-800">
                    <span>{x.profileName}</span>
                    <span className="tabular-nums">
                      {t("stats.rollsCount", { n: x.rolls })} · {qty(x.quantity, x.unit)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function Tile({ label, value, testid }: { label: string; value: string; testid?: string }) {
  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="text-sm text-zinc-500">{label}</div>
      <div className="mt-1 text-3xl font-semibold tabular-nums" data-testid={testid}>
        {value}
      </div>
    </div>
  );
}

/** Stacked bars per day: printed (blue) and unknown (amber, status "warning"), 2px gaps, hover tooltip. */
function DayChart({ days }: { days: Summary["perDay"] }) {
  const { t } = useTranslation();
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...days.map((d) => d.printed + d.unknown));
  const ticks = useMemo(() => niceTicks(max), [max]);
  const top = ticks.at(-1)!;
  const W = 720;
  const H = 200;
  const L = 36;
  const B = 22;
  const plotW = W - L;
  const T = 10;
  const plotH = H - B - T;
  const slot = plotW / days.length;
  const bw = Math.max(1, slot - 2);
  const y = (v: number) => T + plotH - (v / top) * plotH;
  const labelEvery = Math.ceil(days.length / 8);
  const anyUnknown = days.some((d) => d.unknown > 0);
  const h = hover !== null ? days[hover] : null;
  return (
    <div className="relative">
      {anyUnknown && (
        <div className="mb-2 flex gap-4 text-xs text-zinc-600 dark:text-zinc-400">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm bg-blue-600 dark:bg-blue-400" /> {t("stats.printed")}
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm bg-amber-500" /> {t("stats.unknown")}
          </span>
        </div>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={t("stats.perDay")} onMouseLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W} y1={y(v)} y2={y(v)} className="stroke-zinc-200 dark:stroke-zinc-800" strokeWidth={1} />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" className="fill-zinc-500 text-[11px] tabular-nums">
              {v}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const x = L + i * slot + (slot - bw) / 2;
          const hp = (d.printed / top) * plotH;
          const hu = (d.unknown / top) * plotH;
          const r = Math.min(4, bw / 2);
          return (
            <g key={d.date} onMouseEnter={() => setHover(i)}>
              <rect x={L + i * slot} y={0} width={slot} height={H} fill="transparent" />
              {hp > 0 && <rect x={x} y={T + plotH - hp} width={bw} height={hp} rx={hu > 0 ? 0 : r} className={`fill-blue-600 dark:fill-blue-400 ${hover === i ? "opacity-80" : ""}`} />}
              {hu > 0 && <rect x={x} y={T + plotH - hp - hu - (hp > 0 ? 2 : 0)} width={bw} height={hu} rx={r} className="fill-amber-500" />}
              {i % labelEvery === 0 && (
                <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="fill-zinc-500 text-[11px]">
                  {new Date(`${d.date}T12:00:00Z`).toLocaleDateString(i18n.language, { day: "2-digit", month: "2-digit" })}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {h && hover !== null && (
        <div
          className="pointer-events-none absolute top-0 rounded border border-zinc-200 bg-white px-2 py-1 text-xs shadow dark:border-zinc-700 dark:bg-zinc-900"
          style={{ left: `${Math.min(80, ((L + (hover + 0.5) * slot) / W) * 100)}%` }}
        >
          <div className="font-medium">{new Date(`${h.date}T12:00:00Z`).toLocaleDateString(i18n.language)}</div>
          <div>
            {t("stats.printed")}: {fmt(h.printed)}
          </div>
          {h.unknown > 0 && (
            <div>
              {t("stats.unknown")}: {fmt(h.unknown)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function niceTicks(max: number): number[] {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v < max + step; v += step) out.push(Math.round(v * 1000) / 1000);
  return out.length < 2 ? [0, 1] : out;
}

function BreakdownTable({ items }: { items: Breakdown["items"] }) {
  const { t } = useTranslation();
  if (!items.length) return <p className="text-sm text-zinc-500">{t("stats.empty")}</p>;
  const max = Math.max(...items.map((x) => x.total));
  return (
    <table className="w-full text-sm" data-testid="stats-breakdown">
      <tbody>
        {items.map((x) => (
          <tr key={x.key ?? "-"} className="border-t border-zinc-100 dark:border-zinc-800">
            <td className="w-1/2 py-1.5 pr-2">
              <div className="truncate">{x.name ?? t("stats.none")}</div>
              <div className="mt-1 h-1.5 rounded-full bg-zinc-100 dark:bg-zinc-800">
                <div className="h-1.5 rounded-full bg-blue-600 dark:bg-blue-400" style={{ width: `${(x.total / max) * 100}%` }} />
              </div>
            </td>
            <td className="py-1.5 text-right tabular-nums">{fmt(x.total)}</td>
            <td className="py-1.5 pl-2 text-right text-xs text-zinc-500 tabular-nums">{x.unknown > 0 ? `${fmt(x.unknown)} ${t("stats.unknown").toLowerCase()}` : ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
