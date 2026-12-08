// Kiosk (spec 10.10, D-172): full-screen quick print for one fixed printer – large controls, only the released
// templates, no navigation; leaving only by signing out.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft, LogOut, Minus, Plus, Printer as PrinterIcon } from "lucide-react";
import { validateData } from "@tagwerk/label-format";
import i18n from "../lib/i18n.ts";
import { api, get, newIdempotencyKey, post, type Job, type Me, type Page, type Printer } from "../lib/api.ts";
import { Button, ErrorText } from "../components/ui.tsx";
import { FieldInput, type TemplateDetailDto, type TemplateMetaDto } from "./Templates.tsx";

const strings = (de: boolean) => ({
  choose: de ? "Was soll gedruckt werden?" : "What do you want to print?",
  noPrinter: de ? "Dieser Drucker ist für den Kiosk nicht freigegeben." : "This printer is not released for the kiosk.",
  noTemplates: de ? "Keine Vorlagen freigegeben." : "No templates released.",
  back: de ? "Zurück" : "Back",
  copies: de ? "Anzahl" : "Copies",
  print: de ? "Drucken" : "Print",
  printing: de ? "Wird gedruckt …" : "Printing …",
  done: de ? "Gedruckt" : "Printed",
  held: de ? "Angehalten – bitte Bescheid geben" : "Held – please ask for help",
  failed: de ? "Fehlgeschlagen" : "Failed",
  logout: de ? "Abmelden" : "Sign out",
  preview: de ? "Vorschau" : "Preview",
});
for (const lang of ["de", "en"]) i18n.addResourceBundle(lang, "translation", { kiosk: strings(lang === "de") }, true, false);

interface KioskSettings {
  kioskPrinterIds: string[];
  kioskTemplateIds: string[];
}

export function KioskPage({ printerId }: { printerId: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const nav = useNavigate();
  const me = qc.getQueryData<Me>(["me"]);
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => get<KioskSettings>("/settings") });
  const printers = useQuery({ queryKey: ["printers"], queryFn: () => get<Page<Printer>>("/printers"), refetchInterval: 10_000 });
  const templates = useQuery({ queryKey: ["templates", "kiosk"], queryFn: () => get<{ items: TemplateMetaDto[] }>("/templates") });
  const [picked, setPicked] = useState<string | null>(null);

  const printer = printers.data?.items.find((p) => p.id === printerId);
  const released = settings.data?.kioskPrinterIds.includes(printerId) ?? false;
  // the hub already filters for kiosk users; an admin previewing the kiosk sees the same selection
  const allowed = useMemo(() => {
    const ids = settings.data?.kioskTemplateIds ?? [];
    return (templates.data?.items ?? []).filter((x) => !x.archived && (ids.length ? ids.includes(x.id) : x.kind === "quickformat"));
  }, [templates.data, settings.data]);

  async function logout() {
    await post("/auth/logout").catch(() => undefined);
    qc.clear();
    await nav({ to: "/login" });
  }

  return (
    <div className="flex min-h-dvh flex-col bg-zinc-100 text-lg dark:bg-zinc-950" data-testid="kiosk">
      <header className="flex items-center gap-3 bg-white px-4 py-3 shadow-sm dark:bg-zinc-900">
        <PrinterIcon size={24} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold">{printer?.name ?? "–"}</div>
          <div className="text-sm text-zinc-500">{me?.hubName}</div>
        </div>
        <Button variant="ghost" onClick={() => void logout()} className="!text-base">
          <LogOut size={20} /> {t("kiosk.logout")}
        </Button>
      </header>
      <main className="mx-auto w-full max-w-4xl flex-1 p-4">
        {settings.data && !released ? (
          <p className="rounded-lg bg-amber-50 p-6 text-center text-amber-900 dark:bg-amber-950 dark:text-amber-200">{t("kiosk.noPrinter")}</p>
        ) : picked ? (
          <KioskForm templateId={picked} printerId={printerId} onBack={() => setPicked(null)} />
        ) : (
          <>
            <h1 className="mb-4 text-2xl font-semibold">{t("kiosk.choose")}</h1>
            {allowed.length === 0 && templates.data && <p className="text-zinc-500">{t("kiosk.noTemplates")}</p>}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              {allowed.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  data-testid="kiosk-template"
                  onClick={() => setPicked(x.id)}
                  className="min-h-24 rounded-xl bg-white p-4 text-left text-xl font-medium shadow-sm hover:bg-blue-50 active:bg-blue-100 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                >
                  {x.name}
                </button>
              ))}
            </div>
          </>
        )}
      </main>
    </div>
  );
}

function KioskForm({ templateId, printerId, onBack }: { templateId: string; printerId: string; onBack(): void }) {
  const { t } = useTranslation();
  const tpl = useQuery({ queryKey: ["template", templateId], queryFn: () => get<TemplateDetailDto>(`/templates/${templateId}`) });
  const doc = tpl.data?.document;
  const fields = useMemo(() => [...(doc?.fields ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)), [doc]);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [copies, setCopies] = useState(1);
  const [preview, setPreview] = useState<string | null>(null);
  const [status, setStatus] = useState<Job | null>(null);

  useEffect(() => {
    if (doc) setValues(Object.fromEntries(doc.fields.filter((f) => f.default !== undefined).map((f) => [f.key, f.default])));
  }, [doc]);
  const data = useMemo(() => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== "" && v !== undefined)), [values]);
  const errors = doc ? validateData(doc, data).filter((d) => d.severity === "error") : [];

  // preview from the hub, debounced
  useEffect(() => {
    if (!tpl.data || errors.length) return;
    const ctl = new AbortController();
    const timer = setTimeout(async () => {
      const res = await fetch("/api/v1/render?format=png", {
        method: "POST",
        signal: ctl.signal,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Tagwerk-CSRF": "1" },
        body: JSON.stringify({ template: tpl.data.id, data, printer: printerId }),
      }).catch(() => null);
      if (!res?.ok) return;
      const url = URL.createObjectURL(await res.blob());
      setPreview((old) => {
        if (old) URL.revokeObjectURL(old);
        return url;
      });
    }, 300);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tpl.data, JSON.stringify(data), printerId, errors.length]);

  const print = useMutation({
    mutationFn: () =>
      post<Job>(
        "/print",
        { template: tpl.data!.id, data, printer: printerId, copies, source: "quick" },
        { "Idempotency-Key": newIdempotencyKey() },
      ),
    onSuccess: (j) => setStatus(j),
  });
  // follow the job until it is final
  useEffect(() => {
    if (!status || ["completed", "failed", "unknown", "canceled", "held"].includes(status.state)) return;
    const timer = setTimeout(async () => setStatus(await api<Job>("GET", `/jobs/${status.id}`).catch(() => status)), 800);
    return () => clearTimeout(timer);
  }, [status]);

  const state = status?.state;
  const msg =
    state === "completed" ? t("kiosk.done") : state === "held" ? t("kiosk.held") : state === "failed" || state === "unknown" ? t("kiosk.failed") : status ? t("kiosk.printing") : null;

  return (
    <div className="space-y-4">
      <Button onClick={onBack} className="!text-base">
        <ArrowLeft size={20} /> {t("kiosk.back")}
      </Button>
      <h1 className="text-2xl font-semibold">{tpl.data?.name}</h1>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-4 [&_input]:!py-3 [&_input]:!text-xl [&_textarea]:!text-xl">
          {fields.map((f) => (
            <label key={f.key} className="block space-y-1">
              <span className="text-base text-zinc-600 dark:text-zinc-300">
                {f.label}
                {f.required && <span className="text-red-600"> *</span>}
              </span>
              <FieldInput f={f} value={values[f.key]} onChange={(v) => setValues((s) => ({ ...s, [f.key]: v }))} />
            </label>
          ))}
          <div className="flex items-center gap-3">
            <span className="text-base text-zinc-600 dark:text-zinc-300">{t("kiosk.copies")}</span>
            <Button aria-label="−" className="!h-14 !w-14" onClick={() => setCopies((c) => Math.max(1, c - 1))}>
              <Minus size={24} />
            </Button>
            <span className="w-10 text-center text-2xl tabular-nums" data-testid="kiosk-copies">
              {copies}
            </span>
            <Button aria-label="+" className="!h-14 !w-14" onClick={() => setCopies((c) => Math.min(20, c + 1))}>
              <Plus size={24} />
            </Button>
          </div>
        </div>
        <div className="flex items-center justify-center rounded-xl bg-white p-4 dark:bg-zinc-900">
          {preview ? <img src={preview} alt={t("kiosk.preview")} className="max-h-72 border border-zinc-200 [image-rendering:pixelated]" /> : <div className="h-40" />}
        </div>
      </div>
      <ErrorText error={print.error} />
      <Button
        variant="primary"
        className="!w-full !py-5 !text-2xl"
        disabled={errors.length > 0 || print.isPending || (!!status && !["completed", "failed", "unknown", "canceled", "held"].includes(status.state))}
        onClick={() => {
          setStatus(null);
          print.mutate();
        }}
      >
        <PrinterIcon size={28} /> {t("kiosk.print")}
      </Button>
      {msg && (
        <p
          role="status"
          className={`rounded-lg p-4 text-center text-xl ${state === "completed" ? "bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-200" : state === "held" || state === "failed" || state === "unknown" ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200" : "bg-blue-50 text-blue-900 dark:bg-blue-950 dark:text-blue-200"}`}
        >
          {msg}
        </p>
      )}
    </div>
  );
}
