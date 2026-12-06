// Schnelldruck (spec 10.2, QP-01…QP-09 for M1).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Calendar,
  CalendarPlus,
  Cable,
  Contrast,
  Hash,
  Image as ImageIcon,
  Mail,
  Minus,
  Plus,
  Printer as PrinterIcon,
  QrCode,
  RotateCcw,
  Pencil,
  Rows2,
  Square,
  Type,
  ScanLine,
} from "lucide-react";
import {
  QUICK_FORMATS,
  resolveSize,
  previewSize,
  type LabelDocument,
  type LabelNode,
  type FrameNode,
} from "@tagwerk/label-format";
import type { RenderContext } from "@tagwerk/render";
import {
  api,
  ApiError,
  FINAL_STATES,
  get,
  newIdempotencyKey,
  post,
  type FontEntry,
  type Job,
  type JobDetail,
  type Me,
  type Page,
  type Printer,
} from "../lib/api.ts";
import { onHubEvent } from "../lib/events.ts";
import { toast, useToasts } from "../lib/toast.ts";
import {
  DEFAULT_STYLE,
  fieldData,
  isDefaultStyle,
  isMultiline,
  quickFormat,
  styledDocument,
  type QuickStyle,
} from "../lib/quick.ts";
import { previewClient, type PreviewResult } from "../preview/client.ts";
import { Badge, Button, ErrorText, Input, Select, Toggle } from "../components/ui.tsx";
import { HoldDialog, RollDialog } from "../components/Dialogs.tsx";

const ICONS: Record<string, typeof Type> = {
  type: Type,
  "qr-text": QrCode,
  qr: QrCode,
  "qr-caption": QrCode,
  mail: Mail,
  hash: Hash,
  "big-number": Hash,
  calendar: Calendar,
  image: ImageIcon,
  "two-lines": Rows2,
  address: Mail,
  cable: Cable,
  "cable-flag": Cable,
  barcode: ScanLine,
};

const CSS_PX_PER_MM = 96 / 25.4;
const ZOOMS = [1, 1.5, 2, 3, 4];

function usePrinters() {
  return useQuery({
    queryKey: ["printers"],
    queryFn: () => get<Page<Printer>>("/printers"),
    select: (d) => d.items.filter((p) => p.adopted),
  });
}

export function QuickPrintPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const me = qc.getQueryData<Me>(["me"]);
  const printers = usePrinters();
  const fonts = useQuery({
    queryKey: ["fonts"],
    queryFn: () => get<{ items: FontEntry[] }>("/fonts"),
    staleTime: Infinity,
  });

  // ---------------------------------------------------------------- state
  const [printerId, setPrinterId] = useState<string | null>(null);
  const [formatId, setFormatId] = useState("qf-text");
  const [text, setText] = useState("");
  const [extra, setExtra] = useState<Record<string, string>>({});
  const [style, setStyle] = useState<QuickStyle>(DEFAULT_STYLE);
  const [copies, setCopies] = useState(1);
  const [mono, setMono] = useState(false);
  const [zoom, setZoom] = useState(2);
  const [rollOpen, setRollOpen] = useState(false);
  const [heldJob, setHeldJob] = useState<Job | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  const printer = useMemo(() => {
    const list = printers.data ?? [];
    return (
      list.find((p) => p.id === printerId) ??
      list.find((p) => p.id === me?.user.defaultPrinterId) ??
      list.find((p) => p.isDefault) ??
      list[0] ??
      null
    );
  }, [printers.data, printerId, me]);

  const qf = quickFormat(formatId);
  const doc = useMemo(() => styledDocument(qf, style), [qf, style]);
  const data = useMemo(() => fieldData(qf, text, extra), [qf, text, extra]);
  const multiline = isMultiline(qf);
  const otherFields = (qf.document.fields ?? []).filter((f) => f.key !== qf.primaryField);
  const primary = (qf.document.fields ?? []).find((f) => f.key === qf.primaryField);

  useEffect(() => textRef.current?.focus(), [formatId]);

  // ---------------------------------------------------------------- preview
  const dpi = printer?.capabilities.dpi ?? 203;
  const roll = printer?.loadedRoll ?? null;
  const ctx = useMemo<RenderContext>(() => {
    let size = previewSize(doc);
    let mismatch = false;
    if (roll) {
      const r = resolveSize(doc, { widthMm: roll.profile.widthMm, lengthMm: roll.profile.lengthMm }, "hold");
      if (r.ok) size = r.size;
      else {
        mismatch = true;
        const f = resolveSize(doc, { widthMm: roll.profile.widthMm, lengthMm: roll.profile.lengthMm }, "fit");
        if (f.ok) size = f.size;
      }
    }
    void mismatch;
    return {
      size,
      dpi,
      locale: i18n.language === "en" ? "en" : "de",
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      builtins: {
        now: new Date().toISOString(),
        printer: { name: printer?.name ?? "" },
        media: { name: roll?.profile.name ?? "" },
        user: { name: me?.user.displayName || me?.user.username || "" },
        copy: { index: 1, count: copies },
        record: { index: 1, count: 1 },
      },
    };
  }, [doc, roll, dpi, i18n.language, printer?.name, me, copies]);

  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1;
  const effPxPerMm = mono ? dpi / 25.4 : CSS_PX_PER_MM * zoom * dpr;

  useEffect(() => {
    if (!fonts.data) return;
    const client = previewClient(fonts.data.items);
    let alive = true;
    client
      .render({ doc, data, ctx, mode: mono ? "mono" : "gray", pxPerMm: mono ? undefined : effPxPerMm })
      .then((r) => {
        if (!alive || !r) return;
        setPreview(r);
        setPreviewError(null);
      })
      .catch((e: Error) => alive && setPreviewError(e.message));
    return () => {
      alive = false;
    };
  }, [fonts.data, doc, data, ctx, mono, effPxPerMm]);

  const page = preview?.pages[0];
  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !page) return;
    c.width = page.width;
    c.height = page.height;
    const g = c.getContext("2d")!;
    g.putImageData(
      new ImageData(
        new Uint8ClampedArray(page.rgba.buffer as ArrayBuffer, page.rgba.byteOffset, page.rgba.byteLength),
        page.width,
        page.height,
      ),
      0,
      0,
    );
  }, [page]);
  const cssW = page ? (page.width / effPxPerMm) * CSS_PX_PER_MM * zoom : 0;
  const cssH = page ? (page.height / effPxPerMm) * CSS_PX_PER_MM * zoom : 0;
  const radiusCss = 1.5 * CSS_PX_PER_MM * zoom;

  // ---------------------------------------------------------------- printing
  const tracked = useRef(new Map<string, number>());
  useEffect(
    () =>
      onHubEvent((type, payload) => {
        if (type !== "job.updated") return;
        const j = payload as unknown as Job;
        const toastId = tracked.current.get(j.id);
        if (toastId === undefined) return;
        if (j.state === "held") {
          setHeldJob(j);
          useToasts.getState().update(toastId, { title: t("quick.held"), body: j.title, tone: "warn" });
        } else {
          const tone =
            j.state === "completed"
              ? "ok"
              : j.state === "failed"
                ? "error"
                : j.state === "unknown"
                  ? "warn"
                  : "info";
          useToasts
            .getState()
            .update(toastId, {
              title: `${t(`state.${j.state}`)} · ${j.labelsDone}/${j.labelCount}`,
              body: j.errorMessage ?? j.title,
              tone,
            });
        }
        if (FINAL_STATES.includes(j.state)) tracked.current.delete(j.id);
      }),
    [t],
  );

  const track = useCallback(
    (job: Job) => {
      const id = toast({
        title: `${t("quick.sent")} · ${t(`state.${job.state}`)}`,
        body: job.title,
        tone: job.state === "held" ? "warn" : "info",
        jobId: job.id,
      });
      if (!FINAL_STATES.includes(job.state)) tracked.current.set(job.id, id);
      if (job.state === "held") setHeldJob(job);
      void qc.invalidateQueries({ queryKey: ["jobs"] });
    },
    [qc, t],
  );

  const print = useMutation({
    mutationFn: async () => {
      if (!printer) throw new Error(t("quick.noPrinter"));
      const firstLine = (text.split("\n")[0] ?? "").trim();
      const body = {
        ...(isDefaultStyle(style) ? { template: qf.id } : { document: doc }),
        data,
        printer: printer.id,
        copies,
        source: "quick" as const,
        title: (firstLine || qf.name[i18n.language === "en" ? "en" : "de"]).slice(0, 80),
      };
      return post<Job>("/print", body, { "Idempotency-Key": newIdempotencyKey() });
    },
    onSuccess: track,
  });

  function doPrint() {
    if (print.isPending || !printer) return;
    const n = copies;
    if (n >= 10 && !confirm(t("quick.confirmMany", { n }))) return;
    print.mutate();
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) {
    if (e.key !== "Enter") return;
    if (multiline ? e.ctrlKey || e.metaKey : !e.shiftKey) {
      e.preventDefault();
      doPrint();
    }
  }

  async function selectPrinter(id: string) {
    setPrinterId(id);
    await api("PUT", "/auth/me/default-printer", { printerId: id }).catch(() => undefined);
    void qc.invalidateQueries({ queryKey: ["me"] });
  }

  // ---------------------------------------------------------------- history (QP-09)
  function edit(j: JobDetail) {
    const docJ = j.document;
    const fmt =
      j.templateId && QUICK_FORMATS.some((q) => q.id === j.templateId)
        ? j.templateId
        : QUICK_FORMATS.find((q) => q.document.meta?.name === docJ?.meta?.name)?.id;
    if (fmt) setFormatId(fmt);
    const q = quickFormat(fmt ?? formatId);
    const rec = (j.records?.[0] ?? {}) as Record<string, unknown>;
    setText(String(rec[q.primaryField] ?? ""));
    setExtra(
      Object.fromEntries(
        Object.entries(rec)
          .filter(([k]) => k !== q.primaryField)
          .map(([k, v]) => [k, String(v)]),
      ),
    );
    setCopies(j.copies);
    setStyle(docJ ? detectStyle(docJ) : DEFAULT_STYLE);
    textRef.current?.focus();
  }

  // ---------------------------------------------------------------- render
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 p-3 md:p-6 lg:flex-row">
      <div className="min-w-0 flex-1 space-y-4">
        {/* 1. printer bar */}
        <section className="flex flex-wrap items-center gap-3 rounded-lg bg-white p-3 shadow-sm dark:bg-zinc-900">
          <PrinterIcon size={18} className="text-zinc-500" />
          {printers.data && printers.data.length === 0 ? (
            <span className="text-sm text-zinc-600">{t("quick.noPrinter")}</span>
          ) : (
            <Select
              aria-label={t("quick.printer")}
              className="w-auto min-w-40"
              value={printer?.id ?? ""}
              onChange={(e) => void selectPrinter(e.target.value)}
            >
              {(printers.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
          {printer && (
            <>
              <Badge state={printer.online ? printer.status.state : "offline"}>
                {t(`printerState.${printer.online ? printer.status.state : "offline"}`, {
                  defaultValue: printer.status.state,
                })}
              </Badge>
              {printer.online && printer.status.conditions.length > 0 && (
                <span className="text-xs text-red-600 dark:text-red-400" role="status">
                  {printer.status.conditions
                    .map((c) => t(`condition.${c.code}`, { defaultValue: c.message ?? c.code }))
                    .join(", ")}
                </span>
              )}
              <button
                type="button"
                onClick={() => setRollOpen(true)}
                className="flex items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800"
                title={t("quick.changeRoll")}
              >
                {roll ? (
                  <>
                    <span>
                      {roll.profile.name}
                      <span className="block h-1.5 w-28 overflow-hidden rounded bg-zinc-200 dark:bg-zinc-700">
                        <span
                          className={`block h-full ${roll.remainingQuantity <= roll.warnThreshold ? "bg-amber-500" : "bg-green-600"}`}
                          style={{
                            width: `${Math.max(0, Math.min(100, (roll.remainingQuantity / Math.max(1, roll.initialQuantity)) * 100))}%`,
                          }}
                        />
                      </span>
                    </span>
                    <span className="text-xs text-zinc-500">
                      {t("printers.remaining", { n: Math.round(roll.remainingQuantity) })}
                    </span>
                  </>
                ) : (
                  <span className="text-zinc-500">{t("quick.noRoll")}</span>
                )}
              </button>
            </>
          )}
        </section>

        {/* 2. formats */}
        <section role="radiogroup" aria-label={t("quick.formats")} className="flex flex-wrap gap-1.5">
          {QUICK_FORMATS.map((q) => {
            const Icon = ICONS[q.icon] ?? Square;
            const active = q.id === formatId;
            return (
              <button
                key={q.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setFormatId(q.id)}
                className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm ${active ? "border-blue-600 bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200" : "border-zinc-300 bg-white hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"}`}
              >
                <Icon size={15} /> {q.name[i18n.language === "en" ? "en" : "de"]}
              </button>
            );
          })}
        </section>

        {/* 3. input */}
        <section className="space-y-2">
          {primary?.type === "image" ? (
            <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
              {t("quick.imageLater")}
            </p>
          ) : (
            <textarea
              ref={textRef}
              autoFocus
              aria-label={primary?.label ?? "Text"}
              rows={multiline ? 3 : 1}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKey}
              placeholder={t("quick.placeholder")}
              className="w-full resize-y rounded-lg border border-zinc-300 bg-white p-3 text-lg dark:border-zinc-700 dark:bg-zinc-900"
            />
          )}
          {otherFields.filter((f) => f.type !== "image").length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2">
              {otherFields
                .filter((f) => f.type !== "image")
                .map((f) => (
                  <Input
                    key={f.key}
                    aria-label={f.label}
                    placeholder={f.label}
                    value={extra[f.key] ?? ""}
                    onChange={(e) => setExtra({ ...extra, [f.key]: e.target.value })}
                    onKeyDown={onKey}
                  />
                ))}
            </div>
          )}
        </section>

        {/* 5. tools */}
        <section className="flex flex-wrap items-center gap-1 rounded-lg bg-white p-1.5 shadow-sm dark:bg-zinc-900">
          <Toggle
            label={t("quick.bold")}
            pressed={style.bold}
            onPressedChange={(v) => setStyle({ ...style, bold: v })}
          >
            <Bold size={16} />
          </Toggle>
          <Toggle
            label={t("quick.alignLeft")}
            pressed={style.align === "left"}
            onPressedChange={(v) => setStyle({ ...style, align: v ? "left" : null })}
          >
            <AlignLeft size={16} />
          </Toggle>
          <Toggle
            label={t("quick.alignCenter")}
            pressed={style.align === "center"}
            onPressedChange={(v) => setStyle({ ...style, align: v ? "center" : null })}
          >
            <AlignCenter size={16} />
          </Toggle>
          <Toggle
            label={t("quick.alignRight")}
            pressed={style.align === "right"}
            onPressedChange={(v) => setStyle({ ...style, align: v ? "right" : null })}
          >
            <AlignRight size={16} />
          </Toggle>
          <Toggle
            label={t("quick.border")}
            pressed={style.border}
            onPressedChange={(v) => setStyle({ ...style, border: v })}
          >
            <Square size={16} />
          </Toggle>
          <Toggle
            label={t("quick.invert")}
            pressed={style.invert}
            onPressedChange={(v) => setStyle({ ...style, invert: v })}
          >
            <Contrast size={16} />
          </Toggle>
          <Toggle
            label={t("quick.addDate")}
            pressed={style.date}
            onPressedChange={(v) => setStyle({ ...style, date: v })}
          >
            <CalendarPlus size={16} />
          </Toggle>
          <div className="ml-auto flex items-center gap-1">
            <span className="text-sm text-zinc-500">{t("common.copies")}</span>
            <Button variant="ghost" aria-label="-1" onClick={() => setCopies(Math.max(1, copies - 1))}>
              <Minus size={14} />
            </Button>
            <input
              aria-label={t("common.copies")}
              type="number"
              min={1}
              max={999}
              value={copies}
              onChange={(e) => setCopies(Math.max(1, Math.min(999, Number(e.target.value) || 1)))}
              className="w-14 rounded-md border border-zinc-300 bg-white px-1 py-1 text-center text-sm dark:border-zinc-700 dark:bg-zinc-900"
            />
            <Button variant="ghost" aria-label="+1" onClick={() => setCopies(Math.min(999, copies + 1))}>
              <Plus size={14} />
            </Button>
          </div>
        </section>

        {/* 4. preview */}
        <section className="rounded-lg bg-zinc-200/70 p-4 dark:bg-zinc-800/60">
          <div className="mb-2 flex flex-wrap items-center gap-3 text-sm">
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={mono} onChange={(e) => setMono(e.target.checked)} />{" "}
              {t("quick.mono")}
            </label>
            <label className="flex items-center gap-1.5">
              {t("quick.zoom")}
              <select
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
                className="rounded border border-zinc-300 bg-white px-1 dark:border-zinc-700 dark:bg-zinc-900"
              >
                {ZOOMS.map((z) => (
                  <option key={z} value={z}>
                    {z * 100}%
                  </option>
                ))}
              </select>
            </label>
            {preview && (
              <span className="ml-auto text-xs text-zinc-500" data-testid="preview-ms">
                {t("quick.renderMs", { ms: preview.ms })}
              </span>
            )}
          </div>
          <div className="flex min-h-32 items-center justify-center overflow-auto py-2">
            <div
              className="overflow-hidden bg-white shadow-md"
              style={{ width: cssW, height: cssH, borderRadius: radiusCss }}
            >
              <canvas
                ref={canvasRef}
                data-testid="preview"
                className={mono ? "pixelated" : ""}
                style={{ width: cssW, height: cssH, display: "block" }}
              />
            </div>
          </div>
          {previewError && <p className="text-sm text-red-600">{previewError}</p>}
          {preview && preview.diagnostics.length > 0 && (
            <ul className="mt-1 text-xs text-amber-700 dark:text-amber-300">
              {preview.diagnostics.map((d, i) => (
                <li key={i}>⚠ {d.message}</li>
              ))}
            </ul>
          )}
        </section>

        {/* 6. print */}
        <div className="flex items-center gap-3">
          <Button
            variant="primary"
            className="px-6 py-2.5 text-base"
            onClick={doPrint}
            disabled={!printer || print.isPending || primary?.type === "image"}
          >
            <PrinterIcon size={18} /> {t("quick.print")}
          </Button>
          <span className="text-xs text-zinc-500">
            {multiline ? t("quick.printHintMulti") : t("quick.printHint")}
          </span>
        </div>
        <ErrorText
          error={
            print.error instanceof ApiError && print.error.body.errors
              ? new Error(`${print.error.detail}: ${JSON.stringify(print.error.body.errors)}`)
              : print.error
          }
        />
      </div>

      {/* 8. history */}
      <History onEdit={edit} onReprint={track} />

      {printer && <RollDialog printer={printer} open={rollOpen} onOpenChange={setRollOpen} />}
      <HoldDialog job={heldJob} onClose={() => setHeldJob(null)} />
    </div>
  );
}

function detectStyle(doc: LabelDocument): QuickStyle {
  const root = doc.pages[0]?.root as FrameNode | undefined;
  let firstText: Extract<LabelNode, { type: "text" }> | null = null;
  const walk = (n: LabelNode) => {
    if (firstText) return;
    if (n.type === "text" && n.id !== "qf_date") firstText = n;
    else if (n.type === "frame") n.children.forEach(walk);
  };
  if (root) walk(root);
  const ft = firstText as Extract<LabelNode, { type: "text" }> | null;
  return {
    bold: ft?.style?.font?.weight === 700,
    align: (ft?.alignH as QuickStyle["align"]) ?? null,
    border: !!root?.border,
    invert: !!root?.invert,
    date: !!root?.children.some((c) => c.id === "qf_date"),
  };
}

function History({ onEdit, onReprint }: { onEdit(j: JobDetail): void; onReprint(j: Job): void }) {
  const { t } = useTranslation();
  const jobs = useQuery({
    queryKey: ["jobs", "quick-history"],
    queryFn: () => get<Page<Job>>("/jobs?mine=true&source=quick&limit=100"),
  });
  const reprint = useMutation({
    mutationFn: (id: string) => post<Job>(`/jobs/${id}/reprint`, { confirm: true }),
    onSuccess: onReprint,
  });
  const editJob = useMutation({
    mutationFn: (id: string) => get<JobDetail>(`/jobs/${id}`),
    onSuccess: onEdit,
  });
  const items = jobs.data?.items ?? [];
  return (
    <aside className="w-full shrink-0 lg:w-72" aria-label={t("quick.history")}>
      <h2 className="mb-2 text-sm font-semibold text-zinc-600 dark:text-zinc-400">{t("quick.history")}</h2>
      {items.length === 0 && <p className="text-sm text-zinc-500">{t("quick.historyEmpty")}</p>}
      <ul className="space-y-2">
        {items.map((j) => (
          <li key={j.id} className="flex gap-2 rounded-md bg-white p-2 shadow-sm dark:bg-zinc-900">
            <div className="flex h-12 w-20 shrink-0 items-center justify-center overflow-hidden rounded bg-zinc-100 dark:bg-zinc-800">
              {j.hasArtifact && (
                <img
                  src={`/api/v1/jobs/${j.id}/labels/0.png`}
                  alt=""
                  loading="lazy"
                  className="max-h-full max-w-full bg-white"
                  style={{ imageRendering: "pixelated" }}
                />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{j.title}</div>
              <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                <Badge state={j.state}>{t(`state.${j.state}`)}</Badge>
                <span>
                  {j.labelsDone}/{j.labelCount}
                </span>
              </div>
              <div className="mt-1 flex gap-1">
                <button
                  type="button"
                  title={t("quick.reprint")}
                  aria-label={t("quick.reprint")}
                  disabled={!j.hasArtifact || reprint.isPending}
                  onClick={() => reprint.mutate(j.id)}
                  className="rounded p-1 hover:bg-zinc-100 disabled:opacity-40 dark:hover:bg-zinc-800"
                >
                  <RotateCcw size={14} />
                </button>
                <button
                  type="button"
                  title={t("quick.edit")}
                  aria-label={t("quick.edit")}
                  onClick={() => editJob.mutate(j.id)}
                  className="rounded p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  <Pencil size={14} />
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
      <ErrorText error={reprint.error ?? editJob.error} />
    </aside>
  );
}
