// Template library and template detail (spec 10.3).
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Archive, Copy, Download, Pencil, Plus, Printer as PrinterIcon, Star, Upload } from "lucide-react";
import {
  contractHash,
  diffContract,
  previewSize,
  resolveSize,
  sampleData,
  validateData,
  type FieldDef,
  type LabelDocument,
  type ResolvedSize,
} from "@tagwerk/label-format";
import type { RenderContext } from "@tagwerk/render";
import { api, get, newIdempotencyKey, post, type FontEntry, type Job, type Me, type MediaProfile, type Printer } from "../lib/api.ts";
import { Button, ErrorText, Input, Modal, Select } from "../components/ui.tsx";
import { useToasts } from "../lib/toast.ts";
import { previewClient } from "../preview/client.ts";
import { autoMapping, detectHeader, parseTable, rangeValues, tableRecords, type RangeSpec } from "../lib/series.ts";
import "../designer/i18n.ts";

export interface TemplateMetaDto {
  id: string;
  kind: "template" | "component" | "quickformat";
  name: string;
  description: string | null;
  tags: string[];
  favorite: boolean;
  archived: boolean;
  currentVersion: number;
  recommendedMediaProfileIds: string[];
  updatedAt: string;
  lastPrintedAt: string | null;
  printCount: number;
  document?: LabelDocument;
}

const sizeBadge = (doc?: LabelDocument) =>
  !doc ? "" : doc.size.mode === "fixed" ? `${doc.size.widthMm}×${doc.size.heightMm}` : "flex";

function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function usePrinters() {
  return useQuery({ queryKey: ["printers"], queryFn: () => get<{ items: Printer[] }>("/printers"), select: (r) => r.items.filter((p) => p.adopted) });
}

// ================================================================================================ library

export function TemplatesPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const nav = useNavigate();
  const toast = useToasts((s) => s.push);
  const me = qc.getQueryData<Me>(["me"]);
  const canWrite = !!me?.permissions.includes("templates:write");
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [fav, setFav] = useState(false);
  const [archived, setArchived] = useState(false);
  const [kind, setKind] = useState<"template" | "component">("template");
  const [sort, setSort] = useState<"name" | "updated" | "used">("name");
  const [fitPrinter, setFitPrinter] = useState("");
  const printers = usePrinters();
  const params = new URLSearchParams({ kind, sort, withDocument: "true", ...(q ? { q } : {}), ...(tag ? { tag } : {}), ...(fav ? { favorite: "true" } : {}), ...(archived ? { archived: "true" } : {}) });
  const list = useQuery({ queryKey: ["templates", params.toString()], queryFn: () => get<{ items: TemplateMetaDto[] }>(`/templates?${params}`) });
  const allTags = useQuery({ queryKey: ["templates", "tags"], queryFn: () => get<{ items: TemplateMetaDto[] }>("/templates"), select: (r) => [...new Set(r.items.flatMap((x) => x.tags))].filter((x) => x !== "schnellformat").sort() });
  const roll = printers.data?.find((p) => p.id === fitPrinter)?.loadedRoll;
  const items = (list.data?.items ?? []).filter((x) => {
    if (!roll || !x.document) return true;
    try {
      return resolveSize(x.document, { widthMm: roll.profile.widthMm, lengthMm: roll.profile.lengthMm }, "hold").ok;
    } catch {
      return false;
    }
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Partial<TemplateMetaDto> }) => api("PATCH", `/templates/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["templates"] }),
  });
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  async function importFile(f: File) {
    try {
      const created = await post<TemplateMetaDto>("/templates/import", JSON.parse(await f.text()));
      toast({ tone: "ok", title: t("tpl.imported", { name: created.name }) });
      await qc.invalidateQueries({ queryKey: ["templates"] });
    } catch (e) {
      toast({ tone: "error", title: t("tpl.importFailed"), body: (e as Error).message });
    }
  }
  async function duplicate(id: string) {
    const c = await post<TemplateMetaDto>(`/templates/${id}/duplicate`, {});
    await qc.invalidateQueries({ queryKey: ["templates"] });
    toast({ tone: "ok", title: t("tpl.duplicated", { name: c.name }) });
  }
  return (
    <div
      className={`space-y-4 p-4 md:p-6 ${dragOver ? "outline-dashed outline-2 outline-blue-500" : ""}`}
      onDragOver={(e) => {
        if (!canWrite) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const f = e.dataTransfer.files[0];
        if (f && canWrite) void importFile(f);
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-xl font-semibold">{t("tpl.library")}</h1>
        {canWrite && (
          <>
            <Button onClick={() => fileRef.current?.click()}><Upload size={14} /> {t("tpl.import")}</Button>
            <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
            <Button variant="primary" onClick={() => void nav({ to: "/designer/new" })}><Plus size={14} /> {t("tpl.new")}</Button>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Input className="w-56" placeholder={t("tpl.search")} aria-label={t("tpl.search")} value={q} onChange={(e) => setQ(e.target.value)} />
        <Select className="w-36" aria-label={t("tpl.kind")} value={kind} onChange={(e) => setKind(e.target.value as "template" | "component")}>
          <option value="template">{t("tpl.templates")}</option>
          <option value="component">{t("tpl.components")}</option>
        </Select>
        <Select className="w-36" aria-label={t("tpl.tag")} value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">{t("tpl.allTags")}</option>
          {(allTags.data ?? []).map((x) => <option key={x} value={x}>{x}</option>)}
        </Select>
        <Select className="w-44" aria-label={t("tpl.fitsRoll")} value={fitPrinter} onChange={(e) => setFitPrinter(e.target.value)}>
          <option value="">{t("tpl.anySize")}</option>
          {(printers.data ?? []).map((p) => <option key={p.id} value={p.id}>{t("tpl.fitsPrinter", { name: p.name })}</option>)}
        </Select>
        <Select className="w-40" aria-label={t("tpl.sort")} value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
          <option value="name">{t("tpl.sortName")}</option>
          <option value="updated">{t("tpl.sortUpdated")}</option>
          <option value="used">{t("tpl.sortUsed")}</option>
        </Select>
        <label className="flex items-center gap-1"><input type="checkbox" checked={fav} onChange={(e) => setFav(e.target.checked)} /> {t("tpl.favorites")}</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> {t("tpl.archive")}</label>
      </div>
      {list.error && <ErrorText error={list.error} />}
      {items.length === 0 && !list.isLoading && (
        <p className="rounded-lg border border-dashed border-zinc-300 p-8 text-center text-sm text-zinc-500 dark:border-zinc-700">{canWrite ? t("tpl.emptyWrite") : t("tpl.empty")}</p>
      )}
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3">
        {items.map((x) => (
          <li key={x.id} className="flex flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
            <Link to="/templates/$id" params={{ id: x.id }} className="flex aspect-[2/1] items-center justify-center bg-zinc-100 p-3 dark:bg-zinc-950">
              <img src={`/api/v1/templates/${x.id}/thumbnail.png?v=${x.currentVersion}`} alt="" loading="lazy" className="max-h-full max-w-full shadow-sm [image-rendering:pixelated]" />
            </Link>
            <div className="flex flex-1 flex-col gap-1 p-3 text-sm">
              <div className="flex items-start gap-2">
                <Link to="/templates/$id" params={{ id: x.id }} className="min-w-0 flex-1 truncate font-medium hover:underline">{x.name}</Link>
                <span className="rounded bg-zinc-100 px-1.5 text-xs dark:bg-zinc-800" title={t("tpl.size")}>{sizeBadge(x.document) === "flex" ? t("tpl.flexible") : sizeBadge(x.document)}</span>
                <button type="button" aria-label={t("tpl.favorite")} aria-pressed={x.favorite} disabled={!canWrite} onClick={() => patch.mutate({ id: x.id, body: { favorite: !x.favorite } })}>
                  <Star size={16} className={x.favorite ? "fill-amber-400 text-amber-500" : "text-zinc-400"} />
                </button>
              </div>
              <div className="flex flex-wrap gap-1">{x.tags.map((g) => <span key={g} className="rounded bg-blue-50 px-1.5 text-xs text-blue-800 dark:bg-blue-950 dark:text-blue-200">{g}</span>)}</div>
              <p className="text-xs text-zinc-500">{x.lastPrintedAt ? t("tpl.lastPrinted", { at: new Date(x.lastPrintedAt).toLocaleDateString() }) : t("tpl.neverPrinted")}</p>
              <div className="mt-auto flex flex-wrap gap-1 pt-1">
                {x.kind === "template" && <Button className="px-2" onClick={() => void nav({ to: "/templates/$id", params: { id: x.id } })}><PrinterIcon size={14} /> {t("tpl.print")}</Button>}
                {canWrite && <Button variant="ghost" className="px-2" aria-label={t("tpl.edit")} title={t("tpl.edit")} onClick={() => void nav({ to: "/designer/$id", params: { id: x.id } })}><Pencil size={14} /></Button>}
                {canWrite && <Button variant="ghost" className="px-2" aria-label={t("tpl.duplicate")} title={t("tpl.duplicate")} onClick={() => void duplicate(x.id)}><Copy size={14} /></Button>}
                <Button variant="ghost" className="px-2" aria-label={t("tpl.export")} title={t("tpl.export")} onClick={async () => download(`${x.id}.tagwerk.json`, await get(`/templates/export/${x.id}`))}><Download size={14} /></Button>
                {canWrite && <Button variant="ghost" className="px-2" aria-label={x.archived ? t("tpl.unarchive") : t("tpl.archiveIt")} title={x.archived ? t("tpl.unarchive") : t("tpl.archiveIt")} onClick={() => patch.mutate({ id: x.id, body: { archived: !x.archived } })}><Archive size={14} /></Button>}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ================================================================================================ detail

export interface TemplateDetailDto extends TemplateMetaDto {
  version: number;
  document: LabelDocument;
  contractHash: string;
}

export function TemplateDetailPage({ id }: { id: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const nav = useNavigate();
  const me = qc.getQueryData<Me>(["me"]);
  const canWrite = !!me?.permissions.includes("templates:write");
  const tpl = useQuery({ queryKey: ["template", id], queryFn: () => get<TemplateDetailDto>(`/templates/${id}`) });
  const [tab, setTab] = useState<"print" | "matrix" | "versions" | "integration">("print");
  if (tpl.isLoading) return <p className="p-6 text-sm text-zinc-500">{t("common.loading")}</p>;
  if (tpl.error || !tpl.data) return <div className="p-6"><ErrorText error={tpl.error} /></div>;
  const d = tpl.data;
  return (
    <div className="space-y-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <Link to="/templates" className="text-sm text-zinc-500 hover:underline">{t("tpl.library")}</Link>
        <span className="text-zinc-300">/</span>
        <h1 className="mr-auto text-xl font-semibold">{d.name} <span className="text-sm font-normal text-zinc-500">v{d.currentVersion}</span></h1>
        {canWrite && <Button onClick={() => void nav({ to: "/designer/$id", params: { id } })}><Pencil size={14} /> {t("tpl.edit")}</Button>}
      </div>
      {d.description && <p className="text-sm text-zinc-600 dark:text-zinc-400">{d.description}</p>}
      <div className="flex gap-1 border-b border-zinc-200 text-sm dark:border-zinc-800" role="tablist">
        {(["print", "matrix", "versions", "integration"] as const).map((x) => (
          <button key={x} type="button" role="tab" aria-selected={tab === x} onClick={() => setTab(x)} className={`px-3 py-2 ${tab === x ? "border-b-2 border-blue-600 font-semibold" : "text-zinc-500"}`}>
            {t(`tpl.tab.${x}`)}
          </button>
        ))}
      </div>
      {tab === "print" && <PrintForm tpl={d} />}
      {tab === "matrix" && <PreviewMatrix tpl={d} canWrite={canWrite} />}
      {tab === "versions" && <Versions tpl={d} canWrite={canWrite} />}
      {tab === "integration" && <Integration tpl={d} />}
    </div>
  );
}

function renderCtx(size: ResolvedSize, dpi: number, lang: string, extra: { printer?: string; media?: string; user?: string } = {}): Omit<RenderContext, "components"> {
  return {
    size,
    dpi,
    locale: lang === "en" ? "en" : "de",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    builtins: {
      now: new Date().toISOString(),
      printer: { name: extra.printer ?? "" },
      media: { name: extra.media ?? "" },
      user: { name: extra.user ?? "" },
      copy: { index: 1, count: 1 },
      record: { index: 1, count: 1 },
    },
  };
}

function useFonts() {
  return useQuery({ queryKey: ["fonts"], queryFn: () => get<{ items: FontEntry[] }>("/fonts"), staleTime: Infinity });
}

/** Draws the rgba of one rendered page. */
function PreviewImage({ page, cssWidth, label }: { page?: { width: number; height: number; rgba: Uint8Array }; cssWidth: number; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !page) return;
    c.width = page.width;
    c.height = page.height;
    c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(page.rgba), page.width, page.height), 0, 0);
  }, [page]);
  return <canvas ref={ref} role="img" aria-label={label} className="bg-white shadow ring-1 ring-zinc-300 dark:ring-zinc-700" style={{ width: cssWidth, height: page ? (cssWidth * page.height) / page.width : cssWidth / 2 }} />;
}

// ------------------------------------------------------------------------------------------------ print form

/** D-171: a list field as a small table – one row per entry, one column per item field; paste from a spreadsheet. */
function ListInput({ f, value, onChange }: { f: FieldDef; value: unknown; onChange(v: unknown): void }) {
  const { t } = useTranslation();
  const cols = f.itemFields ?? [];
  const rows = Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
  const [paste, setPaste] = useState<string | null>(null);
  const set = (next: Record<string, unknown>[]) => onChange(next.length ? next : undefined);
  return (
    <div className="space-y-1" data-testid={`list-${f.key}`}>
      {rows.length > 0 && (
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-zinc-500">
              <th className="w-6" />
              {cols.map((c) => (
                <th key={c.key} className="px-1 font-normal">
                  {c.label}
                  {c.required && <span className="text-red-600"> *</span>}
                </th>
              ))}
              <th className="w-6" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                <td className="pr-1 text-right text-zinc-400">{i + 1}</td>
                {cols.map((c) => (
                  <td key={c.key} className="px-0.5 py-0.5">
                    <FieldInput
                      f={{ ...c, key: `${f.key}-${i}-${c.key}`, label: `${f.label} ${i + 1} ${c.label}` }}
                      value={row[c.key]}
                      onChange={(v) => set(rows.map((r, j) => (j === i ? { ...r, [c.key]: v } : r)))}
                    />
                  </td>
                ))}
                <td>
                  <button type="button" className="px-1 text-red-600" aria-label={`${t("jobs.listRemove")} ${i + 1}`} onClick={() => set(rows.filter((_, j) => j !== i))}>
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="flex flex-wrap gap-2 text-xs">
        <Button type="button" onClick={() => set([...rows, Object.fromEntries(cols.filter((c) => c.default !== undefined).map((c) => [c.key, c.default]))])}>
          <Plus size={13} /> {t("jobs.listAdd")}
        </Button>
        <button type="button" className="text-blue-700 hover:underline dark:text-blue-300" onClick={() => setPaste(paste === null ? "" : null)}>
          {t("jobs.listPaste")}
        </button>
      </div>
      {paste !== null && (
        <div className="space-y-1">
          <p className="text-[11px] text-zinc-500">{t("jobs.listPasteHint", { cols: cols.map((c) => c.label).join(", ") })}</p>
          <textarea
            aria-label={t("jobs.listPaste")}
            className="w-full rounded-md border border-zinc-300 px-2 py-1 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900"
            rows={4}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
          />
          <Button
            type="button"
            onClick={() => {
              const parsed = parseTable(paste).map((r) => Object.fromEntries(cols.map((c, j) => [c.key, r[j] ?? ""]).filter(([, v]) => v !== "")));
              set([...rows, ...parsed]);
              setPaste(null);
            }}
          >
            {t("jobs.listApply")}
          </Button>
        </div>
      )}
    </div>
  );
}

export function FieldInput({ f, value, onChange }: { f: FieldDef; value: unknown; onChange(v: unknown): void }) {
  const id = `f-${f.key}`;
  const common = { id, "aria-label": f.label, placeholder: f.placeholder };
  switch (f.type) {
    case "multiline":
      return <textarea {...common} className="w-full rounded-md border border-zinc-300 px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900" rows={3} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
    case "number":
    case "integer":
      return <Input {...common} inputMode="decimal" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
    case "boolean":
      return <input id={id} type="checkbox" aria-label={f.label} checked={value === true} onChange={(e) => onChange(e.target.checked)} />;
    case "date":
      return <Input {...common} type="date" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
    case "datetime":
      return <Input {...common} type="datetime-local" value={String(value ?? "").slice(0, 16)} onChange={(e) => onChange(e.target.value ? new Date(e.target.value).toISOString() : "")} />;
    case "enum":
      return (
        <Select id={id} aria-label={f.label} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
          <option value="">–</option>
          {(f.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      );
    case "image":
      return (
        <input
          id={id}
          type="file"
          aria-label={f.label}
          accept="image/png,image/jpeg,image/webp"
          className="text-sm"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return onChange(undefined);
            const r = new FileReader();
            r.onload = () => onChange(r.result);
            r.readAsDataURL(file);
          }}
        />
      );
    case "list":
      return <ListInput f={f} value={value} onChange={onChange} />;
    case "rows":
      return <textarea {...common} className="w-full rounded-md border border-zinc-300 px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900" rows={4} value={Array.isArray(value) ? (value as string[][]).map((r) => r.join("\t")).join("\n") : ""} onChange={(e) => onChange(parseTable(e.target.value))} />;
    default:
      return <Input {...common} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  }
}

function PrintForm({ tpl }: { tpl: TemplateDetailDto }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const toast = useToasts((s) => s.push);
  const me = qc.getQueryData<Me>(["me"]);
  const printers = usePrinters();
  const fonts = useFonts();
  const doc = tpl.document;
  const fields = [...doc.fields].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(fields.filter((f) => f.default !== undefined).map((f) => [f.key, f.default])));
  const [printerId, setPrinterId] = useState("");
  const [copies, setCopies] = useState(1);
  const [seriesMode, setSeriesMode] = useState<"off" | "range" | "table">("off");
  const [range, setRange] = useState<RangeSpec & { field: string }>({ field: fields[0]?.key ?? "", prefix: "", start: 1, end: 10, step: 1, digits: 3 });
  const [tableText, setTableText] = useState("");
  const [header, setHeader] = useState<boolean | null>(null);
  const [mappingOverride, setMappingOverride] = useState<Record<string, number | null>>({});
  const [confirm, setConfirm] = useState<number | null>(null);
  const [recIdx, setRecIdx] = useState(0);
  const printer = printers.data?.find((p) => p.id === printerId) ?? printers.data?.find((p) => p.id === me?.user.defaultPrinterId) ?? printers.data?.find((p) => p.isDefault) ?? printers.data?.[0];
  const data = useMemo(() => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== "" && v !== undefined)), [values]);

  const rows = useMemo(() => (seriesMode === "table" ? parseTable(tableText) : []), [seriesMode, tableText]);
  const hasHeader = header ?? detectHeader(rows, fields);
  const mapping = useMemo(() => ({ ...autoMapping(rows, hasHeader, fields), ...mappingOverride }), [rows, hasHeader, fields, mappingOverride]);
  const records = useMemo<Record<string, unknown>[] | null>(() => {
    if (seriesMode === "range") return rangeValues(range).map((v) => ({ ...data, [range.field]: v }));
    if (seriesMode === "table") return tableRecords(rows, hasHeader, mapping, data);
    return null;
  }, [seriesMode, range, rows, hasHeader, mapping, data]);
  const current = records ? (records[Math.min(recIdx, records.length - 1)] ?? data) : data;
  const diags = useMemo(() => validateData(doc, current), [doc, current]);
  const allDiags = useMemo(() => (records ? records.flatMap((r, i) => validateData(doc, r).map((d) => ({ ...d, record: i + 1 }))) : diags), [records, doc, diags]);
  const labelCount = (records?.length ?? 1) * copies;

  const roll = printer?.loadedRoll;
  const size = useMemo(() => {
    if (!roll) return previewSize(doc);
    const r = resolveSize(doc, { widthMm: roll.profile.widthMm, lengthMm: roll.profile.lengthMm }, "hold");
    if (r.ok) return r.size;
    const f = resolveSize(doc, { widthMm: roll.profile.widthMm, lengthMm: roll.profile.lengthMm }, "fit");
    return f.ok ? f.size : previewSize(doc);
  }, [doc, roll]);
  const mismatch = roll ? !resolveSize(doc, { widthMm: roll.profile.widthMm, lengthMm: roll.profile.lengthMm }, "hold").ok : false;
  const [page, setPage] = useState<{ width: number; height: number; rgba: Uint8Array } | undefined>();
  useEffect(() => {
    if (!fonts.data) return;
    let alive = true;
    const mergedData = { ...sampleData({ ...doc, fields: doc.fields.map((f) => ({ ...f, sample: undefined })) }), ...current };
    previewClient(fonts.data.items)
      .render({ doc, data: mergedData, ctx: renderCtx(size, printer?.capabilities.dpi ?? 203, i18n.language, { printer: printer?.name, media: roll?.profile.name, user: me?.user.displayName }), mode: "mono" })
      .then((r) => alive && r && setPage(r.pages[0]))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [fonts.data, doc, current, size, printer, roll, i18n.language, me]);

  const print = useMutation({
    mutationFn: () =>
      post<Job>(
        "/print",
        { template: `${tpl.id}@${tpl.currentVersion}`, ...(records ? { records } : { data }), printer: printer?.id, copies, source: "studio", confirmWarnings: labelCount >= 10 },
        { "Idempotency-Key": newIdempotencyKey() },
      ),
    onSuccess: (job) => {
      toast({ tone: job.state === "held" ? "warn" : "ok", title: t("tpl.printed", { state: job.state }), jobId: job.id });
      setConfirm(null);
    },
    onError: (e) => toast({ tone: "error", title: (e as Error).message }),
  });
  const errors = allDiags.filter((d) => d.severity === "error");
  const go = () => (labelCount >= 10 ? setConfirm(labelCount) : print.mutate());

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,26rem)_1fr]">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!errors.length) go(); }}>
        {fields.map((f) => {
          const err = diags.find((d) => d.field === f.key || (d.details as { field?: string } | undefined)?.field === f.key);
          const mapped = seriesMode === "range" ? range.field === f.key : seriesMode === "table" ? mapping[f.key] !== null && mapping[f.key] !== undefined : false;
          return (
            <div key={f.key} className="space-y-1">
              <label htmlFor={`f-${f.key}`} className="text-sm font-medium">
                {f.label} {f.required && <span className="text-red-600" aria-label={t("tpl.required")}>*</span>}
                {mapped && <span className="ml-2 text-xs text-blue-600">{t("tpl.fromSeries")}</span>}
              </label>
              {!mapped && <FieldInput f={f} value={values[f.key]} onChange={(v) => setValues((s) => ({ ...s, [f.key]: v }))} />}
              {f.help && <p className="text-xs text-zinc-500">{f.help}</p>}
              {err && !mapped && <p className="text-xs text-red-600">{err.message}</p>}
            </div>
          );
        })}
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-sm">{t("common.copies")}<Input type="number" min={1} max={999} className="w-20" value={copies} onChange={(e) => setCopies(Math.max(1, Math.min(999, Number(e.target.value) || 1)))} /></label>
          <label className="text-sm">{t("tpl.printer")}
            <Select className="w-48" value={printer?.id ?? ""} onChange={(e) => setPrinterId(e.target.value)}>
              {(printers.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}{p.loadedRoll ? ` · ${p.loadedRoll.profile.name}` : ""}</option>)}
            </Select>
          </label>
        </div>
        <details open={seriesMode !== "off"} className="rounded-md border border-zinc-200 p-2 dark:border-zinc-800">
          <summary className="cursor-pointer text-sm font-medium">{t("tpl.series")}</summary>
          <div className="mt-2 space-y-2 text-sm">
            <div className="flex gap-3">
              {(["off", "range", "table"] as const).map((m) => (
                <label key={m} className="flex items-center gap-1"><input type="radio" name="series" checked={seriesMode === m} onChange={() => setSeriesMode(m)} /> {t(`tpl.seriesMode.${m}`)}</label>
              ))}
            </div>
            {seriesMode === "range" && (
              <div className="grid grid-cols-3 gap-2">
                <label className="col-span-3">{t("tpl.field")}<Select value={range.field} onChange={(e) => setRange({ ...range, field: e.target.value })}>{fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</Select></label>
                <label>{t("tpl.prefix")}<Input value={range.prefix} onChange={(e) => setRange({ ...range, prefix: e.target.value })} /></label>
                <label>{t("tpl.start")}<Input type="number" value={range.start} onChange={(e) => setRange({ ...range, start: Number(e.target.value) })} /></label>
                <label>{t("tpl.end")}<Input type="number" value={range.end} onChange={(e) => setRange({ ...range, end: Number(e.target.value) })} /></label>
                <label>{t("tpl.step")}<Input type="number" min={1} value={range.step} onChange={(e) => setRange({ ...range, step: Number(e.target.value) || 1 })} /></label>
                <label>{t("tpl.digits")}<Input type="number" min={0} max={12} value={range.digits} onChange={(e) => setRange({ ...range, digits: Number(e.target.value) || 0 })} /></label>
              </div>
            )}
            {seriesMode === "table" && (
              <>
                <textarea aria-label={t("tpl.pasteTable")} placeholder={t("tpl.pasteTable")} className="w-full rounded-md border border-zinc-300 p-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900" rows={5} value={tableText} onChange={(e) => setTableText(e.target.value)} />
                <label className="flex items-center gap-1"><input type="checkbox" checked={hasHeader} onChange={(e) => setHeader(e.target.checked)} /> {t("tpl.firstRowHeader")}</label>
                {rows.length > 0 && (
                  <div className="grid grid-cols-2 gap-1">
                    {fields.map((f) => (
                      <label key={f.key} className="text-xs">{f.label}
                        <Select value={mapping[f.key] === null || mapping[f.key] === undefined ? "" : String(mapping[f.key])} onChange={(e) => setMappingOverride((m) => ({ ...m, [f.key]: e.target.value === "" ? null : Number(e.target.value) }))}>
                          <option value="">–</option>
                          {(rows[0] ?? []).map((c, i) => <option key={i} value={i}>{hasHeader ? c : `${t("tpl.column")} ${i + 1}`}</option>)}
                        </Select>
                      </label>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </details>
        {records && errors.length > 0 && <p className="text-xs text-red-600">{t("tpl.seriesErrors", { count: errors.length, first: `#${(errors[0] as { record?: number }).record}: ${errors[0]!.message}` })}</p>}
        <Button type="submit" variant="primary" disabled={!printer || errors.length > 0 || print.isPending}>
          <PrinterIcon size={14} /> {t("tpl.printN", { count: labelCount })}
        </Button>
      </form>
      <div className="space-y-2">
        <div className="flex min-h-48 items-center justify-center rounded-lg bg-zinc-100 p-6 dark:bg-zinc-950">
          <PreviewImage page={page} cssWidth={Math.min(520, (page?.width ?? 400) / 2)} label={t("tpl.preview")} />
        </div>
        {records && records.length > 1 && (
          <div className="flex items-center justify-center gap-2 text-sm">
            <Button variant="ghost" onClick={() => setRecIdx((i) => Math.max(0, i - 1))}>‹</Button>
            <span className="tabular-nums">{Math.min(recIdx, records.length - 1) + 1} / {records.length}</span>
            <Button variant="ghost" onClick={() => setRecIdx((i) => Math.min(records.length - 1, i + 1))}>›</Button>
          </div>
        )}
        {mismatch && <p className="text-center text-xs text-amber-700">{t("tpl.mismatch")}</p>}
      </div>
      <Modal open={confirm !== null} title={t("tpl.confirmTitle")} onOpenChange={(v) => !v && setConfirm(null)}>
        <p className="text-sm">{t("tpl.confirmText", { count: confirm ?? 0, printer: printer?.name ?? "" })}</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={() => print.mutate()} disabled={print.isPending}>{t("tpl.printN", { count: confirm ?? 0 })}</Button>
        </div>
      </Modal>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ preview matrix

function PreviewMatrix({ tpl, canWrite }: { tpl: TemplateDetailDto; canWrite: boolean }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const fonts = useFonts();
  const profiles = useQuery({ queryKey: ["media-profiles"], queryFn: () => get<{ items: MediaProfile[] }>("/media-profiles") });
  const [extra, setExtra] = useState<{ w: number; h: number }[]>([]);
  const [w, setW] = useState("40");
  const [h, setH] = useState("30");
  const doc = tpl.document;
  const recIds = tpl.recommendedMediaProfileIds.join(",");
  const shown = useMemo(() => {
    const all = profiles.data?.items ?? [];
    const recommended = all.filter((p) => recIds.split(",").includes(p.id));
    return recommended.length ? recommended : all.filter((p) => !p.archived);
  }, [profiles.data, recIds]);
  const cells = useMemo(
    () => [
      ...shown.map((p) => ({ key: p.id, label: p.name, media: { widthMm: p.widthMm, lengthMm: p.lengthMm } })),
      ...extra.map((e, i) => ({ key: `x${i}`, label: `${e.w}×${e.h} mm`, media: { widthMm: e.w, lengthMm: e.h } })),
    ],
    [shown, extra],
  );
  const [results, setResults] = useState<Record<string, { page?: { width: number; height: number; rgba: Uint8Array }; note?: string }>>({});
  useEffect(() => {
    if (!fonts.data) return;
    let alive = true;
    void (async () => {
      const out: typeof results = {};
      const client = previewClient(fonts.data.items);
      for (const c of cells) {
        const r = resolveSize(doc, c.media, "hold");
        if (!r.ok) {
          out[c.key] = { note: t("tpl.doesNotFit") };
          continue;
        }
        const res = await client.render({ doc, data: sampleData(doc), ctx: renderCtx(r.size, 203, i18n.language, { media: c.label }), mode: "mono" }).catch(() => null);
        if (!alive) return;
        out[c.key] = { page: res?.pages[0] };
        setResults({ ...out });
      }
      if (alive) setResults({ ...out });
    })();
    return () => {
      alive = false;
    };
  }, [fonts.data, cells, doc, i18n.language, t]);
  const toggleRecommended = async (pid: string) => {
    const ids = tpl.recommendedMediaProfileIds.includes(pid) ? tpl.recommendedMediaProfileIds.filter((x) => x !== pid) : [...tpl.recommendedMediaProfileIds, pid];
    await api("PATCH", `/templates/${tpl.id}`, { recommendedMediaProfileIds: ids });
    await qc.invalidateQueries({ queryKey: ["template", tpl.id] });
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2 text-sm">
        <label>{t("tpl.width")}<Input className="w-20" value={w} onChange={(e) => setW(e.target.value)} /></label>
        <label>{t("tpl.height")}<Input className="w-20" value={h} onChange={(e) => setH(e.target.value)} /></label>
        <Button onClick={() => Number(w) > 0 && Number(h) > 0 && setExtra((x) => [...x, { w: Number(w), h: Number(h) }])}><Plus size={14} /> {t("tpl.addSize")}</Button>
      </div>
      <ul className="flex flex-wrap items-end gap-6">
        {cells.map((c) => (
          <li key={c.key} className="space-y-1 text-center text-xs">
            {results[c.key]?.page ? <PreviewImage page={results[c.key]!.page} cssWidth={(c.media.widthMm * 96) / 25.4 * 1.5} label={c.label} /> : <div className="flex h-24 w-40 items-center justify-center rounded border border-dashed border-zinc-300 text-zinc-500">{results[c.key]?.note ?? "…"}</div>}
            <div>{c.label}</div>
          </li>
        ))}
      </ul>
      {canWrite && (
        <details className="text-sm">
          <summary className="cursor-pointer">{t("tpl.recommended")}</summary>
          <div className="mt-2 flex flex-wrap gap-3">
            {(profiles.data?.items ?? []).map((p) => (
              <label key={p.id} className="flex items-center gap-1"><input type="checkbox" checked={tpl.recommendedMediaProfileIds.includes(p.id)} onChange={() => void toggleRecommended(p.id)} /> {p.name}</label>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ versions

interface VersionRow {
  version: number;
  changeNote: string | null;
  createdAt: string;
  createdBy: string | null;
  contractHash: string;
}

function Versions({ tpl, canWrite }: { tpl: TemplateDetailDto; canWrite: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const toast = useToasts((s) => s.push);
  const list = useQuery({ queryKey: ["template", tpl.id, "versions"], queryFn: () => get<{ items: VersionRow[] }>(`/templates/${tpl.id}/versions`) });
  const [open, setOpen] = useState<number | null>(null);
  const items = list.data?.items ?? [];
  const restore = async (v: number) => {
    const old = await get<{ document: LabelDocument }>(`/templates/${tpl.id}/versions/${v}`);
    await api("PUT", `/templates/${tpl.id}`, { document: old.document, changeNote: t("tpl.restoredFrom", { v }), expectedVersion: tpl.currentVersion });
    await qc.invalidateQueries({ queryKey: ["template", tpl.id] });
    toast({ tone: "ok", title: t("tpl.restored", { v }) });
  };
  return (
    <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 text-sm dark:divide-zinc-800 dark:border-zinc-800">
      {items.map((v, i) => {
        const prev = items[i + 1];
        const contract = prev && prev.contractHash !== v.contractHash;
        return (
          <li key={v.version} className="p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono">v{v.version}</span>
              {contract && <span className="rounded bg-amber-100 px-1.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200">{t("tpl.contractChange")}</span>}
              <span className="text-zinc-500">{new Date(v.createdAt).toLocaleString()}</span>
              <span className="min-w-0 flex-1 truncate">{v.changeNote ?? ""}</span>
              {prev && <Button variant="ghost" onClick={() => setOpen(open === v.version ? null : v.version)}>{t("tpl.diff")}</Button>}
              {canWrite && v.version !== tpl.currentVersion && <Button onClick={() => void restore(v.version)}>{t("tpl.restore")}</Button>}
            </div>
            {open === v.version && prev && <FieldDiff id={tpl.id} a={prev.version} b={v.version} />}
          </li>
        );
      })}
    </ul>
  );
}

function FieldDiff({ id, a, b }: { id: string; a: number; b: number }) {
  const { t } = useTranslation();
  const q = useQuery({
    queryKey: ["template", id, "diff", a, b],
    queryFn: async () => {
      const [va, vb] = await Promise.all([get<{ document: LabelDocument }>(`/templates/${id}/versions/${a}`), get<{ document: LabelDocument }>(`/templates/${id}/versions/${b}`)]);
      return { diff: diffContract(va.document.fields, vb.document.fields), same: contractHash(va.document.fields) === contractHash(vb.document.fields) };
    },
  });
  if (!q.data) return null;
  const d = q.data.diff;
  return (
    <ul className="mt-2 list-disc pl-6 text-xs text-zinc-600 dark:text-zinc-400">
      {q.data.same && <li>{t("tpl.noFieldChanges")}</li>}
      {d.added.map((k) => <li key={`a${k}`}>{t("des.contractAdded", { key: k })}</li>)}
      {d.removed.map((k) => <li key={`r${k}`}>{t("des.contractRemoved", { key: k })}</li>)}
      {d.typeChanged.map((k) => <li key={`c${k}`}>{t("des.contractChanged", { key: k })}</li>)}
      {d.newlyRequired.filter((k) => !d.added.includes(k)).map((k) => <li key={`q${k}`}>{t("des.contractRequired", { key: k })}</li>)}
    </ul>
  );
}

// ------------------------------------------------------------------------------------------------ integration

function Integration({ tpl }: { tpl: TemplateDetailDto }) {
  const { t } = useTranslation();
  const schema = useQuery({ queryKey: ["template", tpl.id, "jsonschema"], queryFn: () => get<Record<string, unknown>>(`/templates/${tpl.id}/fields?format=jsonschema`) });
  const example = Object.fromEntries(tpl.document.fields.filter((f) => f.sample !== undefined).map((f) => [f.key, f.sample]));
  const curl = `curl -X POST ${location.origin}/api/v1/print \\\n  -H "Authorization: Bearer $TAGWERK_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: $(uuidgen)" \\\n  -d '${JSON.stringify({ template: tpl.id, data: example })}'`;
  return (
    <div className="space-y-4 text-sm">
      <table className="w-full text-left text-xs">
        <thead className="text-zinc-500"><tr><th className="py-1">{t("tpl.key")}</th><th>{t("tpl.label")}</th><th>{t("tpl.type")}</th><th>{t("tpl.required")}</th><th>{t("tpl.sample")}</th></tr></thead>
        <tbody>
          {tpl.document.fields.map((f) => (
            <tr key={f.key} className="border-t border-zinc-200 dark:border-zinc-800">
              <td className="py-1 font-mono">{f.key}</td><td>{f.label}</td><td>{f.type}</td><td>{f.required ? "✓" : ""}</td><td className="truncate">{f.sample === undefined ? "" : String(f.sample)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div>
        <h3 className="mb-1 font-medium">{t("tpl.exampleCurl")}</h3>
        <pre className="overflow-x-auto rounded bg-zinc-900 p-3 text-xs text-zinc-100">{curl}</pre>
      </div>
      <div>
        <h3 className="mb-1 font-medium">JSON Schema</h3>
        <pre className="max-h-80 overflow-auto rounded bg-zinc-100 p-3 text-xs dark:bg-zinc-800">{JSON.stringify(schema.data ?? {}, null, 2)}</pre>
      </div>
      <p className="text-xs text-zinc-500">{t("tpl.usageLater")}</p>
    </div>
  );
}
