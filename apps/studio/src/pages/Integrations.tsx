// Integrations (spec 6.3 "Verwaltung", 6.5, 5.4, 10): targets, API keys and webhooks for admins.
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Copy, KeyRound, Plus, Send, Target, Webhook } from "lucide-react";
import i18n from "../lib/i18n.ts";
import { api, get, post, type MediaProfile, type Page, type Printer } from "../lib/api.ts";
import { toast } from "../lib/toast.ts";
import { Badge, Button, ErrorText, Field, Input, Modal, Select } from "../components/ui.tsx";

// ------------------------------------------------------------------------------------------------ types
export interface TargetInfo {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  mediaProfileId: string | null;
  printerIds: string[];
}
export interface ApiKeyInfo {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  printerIds: string[] | null;
  targetIds: string[] | null;
  confirmPrints: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}
interface Delivery {
  id: string;
  eventType: string | null;
  attempt: number;
  state: "pending" | "delivered" | "failed";
  nextAttemptAt: string | null;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
}
interface WebhookInfo {
  id: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  lastDelivery: Delivery | null;
  failedDeliveries: number;
}

const SCOPES = ["print", "print:raw", "render", "templates:read", "templates:write", "jobs:manage", "printers:manage", "rolls:change", "stats:read", "admin"] as const;
const EVENTS = ["job.created", "job.updated", "job.progress", "printer.updated", "printer.settings_result", "media.low", "media.empty", "node.connected", "node.disconnected", "template.updated"] as const;

// ------------------------------------------------------------------------------------------------ strings
const strings = (de: boolean) => ({
  title: de ? "Integrationen" : "Integrations",
  intro: de
    ? "Hier verbindest du andere Programme mit Tagwerk: Ziele sind feste Druckadressen, API-Schlüssel erlauben fremder Software den Zugriff, Webhooks melden Ereignisse zurück."
    : "Connect other software to Tagwerk: targets are stable print addresses, API keys grant access, webhooks report events back.",
  tabs: { targets: de ? "Ziele" : "Targets", keys: de ? "API-Schlüssel" : "API keys", webhooks: "Webhooks" },
  none: de ? "Noch nichts angelegt." : "Nothing here yet.",
  add: de ? "Neu" : "New",
  save: de ? "Speichern" : "Save",
  edit: de ? "Bearbeiten" : "Edit",
  delete: de ? "Löschen" : "Delete",
  name: "Name",
  newTarget: de ? "Neues Ziel" : "New target",
  newKey: de ? "Neuer API-Schlüssel" : "New API key",
  newHook: de ? "Neuer Webhook" : "New webhook",
  copy: de ? "Kopieren" : "Copy",
  copied: de ? "Kopiert" : "Copied",
  never: de ? "nie" : "never",
  target: {
    help: de
      ? "Ein Ziel ist ein Name wie „werkstatt“, auf den Software druckt. Tagwerk wählt den ersten passenden Drucker der Liste; so kann man Drucker tauschen, ohne die Software anzupassen."
      : "A target is a name like “workshop” that software prints to. Tagwerk picks the first fitting printer of the list, so printers can be swapped without changing the software.",
    slug: de ? "Kennung (für die API)" : "Slug (used by the API)",
    slugHint: de ? "Kleinbuchstaben, Ziffern, Bindestrich" : "lower case, digits, dash",
    description: de ? "Beschreibung" : "Description",
    profile: de ? "Medienprofil (optional)" : "Media profile (optional)",
    profileHint: de
      ? "Bevorzugt Drucker, in denen diese Rolle liegt. Liegt sie nirgends, wartet der Job auf einen Rollenwechsel."
      : "Prefers printers with this roll loaded. If none has it, the job waits for a roll change.",
    anyProfile: de ? "egal" : "any",
    printers: de ? "Drucker (in Reihenfolge)" : "Printers (in order)",
    confirmDelete: de ? "Ziel „{{name}}“ löschen?" : "Delete target “{{name}}”?",
    example: de ? "Beispiel" : "Example",
  },
  key: {
    help: de
      ? "Fremde Software meldet sich mit einem Schlüssel an. Gib ihm nur die Rechte, die er braucht."
      : "Other software authenticates with a key. Grant only the permissions it needs.",
    scopes: de ? "Rechte" : "Permissions",
    targets: de ? "Nur auf diese Ziele drucken" : "Print only to these targets",
    targetsHint: de ? "Keine Auswahl = alle Drucker" : "None selected = all printers",
    confirm: de ? "Jeder Druck muss im Studio bestätigt werden (empfohlen für KI-Programme)" : "Every print must be confirmed in the studio (recommended for AI clients)",
    expires: de ? "Läuft ab am (optional)" : "Expires on (optional)",
    lastUsed: de ? "Zuletzt benutzt" : "Last used",
    revoke: de ? "Widerrufen" : "Revoke",
    revoked: de ? "widerrufen" : "revoked",
    active: de ? "aktiv" : "active",
    confirmRevoke: de ? "Schlüssel „{{name}}“ widerrufen? Programme, die ihn nutzen, verlieren sofort den Zugriff." : "Revoke key “{{name}}”? Software using it loses access immediately.",
    tokenTitle: de ? "Schlüssel erstellt" : "Key created",
    tokenOnce: de ? "Kopiere den Schlüssel jetzt. Er wird nur dieses eine Mal angezeigt." : "Copy the key now. It is shown only this once.",
    scope: {
      print: de ? "Drucken" : "Print",
      "print_raw": de ? "Rohdaten (ZPL) drucken" : "Print raw data (ZPL)",
      render: de ? "Vorschau rendern (PNG/PDF)" : "Render previews (PNG/PDF)",
      "templates_read": de ? "Vorlagen lesen" : "Read templates",
      "templates_write": de ? "Vorlagen bearbeiten" : "Edit templates",
      "jobs_manage": de ? "Jobs verwalten" : "Manage jobs",
      "printers_manage": de ? "Drucker verwalten" : "Manage printers",
      "rolls_change": de ? "Rollen wechseln" : "Change rolls",
      "stats_read": de ? "Statistik lesen" : "Read statistics",
      admin: de ? "Admin (alles)" : "Admin (everything)",
    } as Record<string, string>,
  },
  hook: {
    help: de
      ? "Tagwerk ruft bei Ereignissen eine Adresse auf, z. B. wenn ein Druck fertig ist. Jede Nachricht ist mit dem Geheimnis signiert."
      : "Tagwerk calls a URL on events, e.g. when a print has finished. Every message is signed with the secret.",
    url: "URL",
    events: de ? "Ereignisse" : "Events",
    all: de ? "Alle Ereignisse" : "All events",
    enabled: de ? "Aktiv" : "Enabled",
    paused: de ? "Pausiert" : "Paused",
    pause: de ? "Pausieren" : "Pause",
    resume: de ? "Fortsetzen" : "Resume",
    test: de ? "Test senden" : "Send test",
    testOk: de ? "Test zugestellt (HTTP {{status}})" : "Test delivered (HTTP {{status}})",
    testFail: de ? "Test fehlgeschlagen: {{error}}" : "Test failed: {{error}}",
    rotate: de ? "Neues Geheimnis" : "New secret",
    confirmRotate: de ? "Neues Geheimnis erzeugen? Das alte wird sofort ungültig." : "Create a new secret? The old one stops working immediately.",
    secretTitle: de ? "Geheimnis" : "Secret",
    secretOnce: de
      ? "Damit prüft der Empfänger den Header Tagwerk-Signature. Es wird nur dieses eine Mal angezeigt."
      : "The receiver uses it to verify the Tagwerk-Signature header. It is shown only this once.",
    deliveries: de ? "Zustellungen" : "Deliveries",
    redeliver: de ? "Erneut senden" : "Redeliver",
    failed: de ? "{{n}} fehlgeschlagen" : "{{n}} failed",
    lastOk: de ? "zuletzt zugestellt" : "last delivered",
    state: {
      pending: de ? "ausstehend" : "pending",
      delivered: de ? "zugestellt" : "delivered",
      failed: de ? "fehlgeschlagen" : "failed",
    } as Record<string, string>,
    nextTry: de ? "nächster Versuch {{at}}" : "next try {{at}}",
    confirmDelete: de ? "Webhook „{{name}}“ löschen?" : "Delete webhook “{{name}}”?",
  },
});
for (const lang of ["de", "en"]) i18n.addResourceBundle(lang, "translation", { int: strings(lang === "de") }, true, false);

// ------------------------------------------------------------------------------------------------ page
type Tab = "targets" | "keys" | "webhooks";

export function IntegrationsPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("targets");
  const tabs: { id: Tab; icon: typeof Target }[] = [
    { id: "targets", icon: Target },
    { id: "keys", icon: KeyRound },
    { id: "webhooks", icon: Webhook },
  ];
  return (
    <div className="mx-auto max-w-5xl p-3 md:p-6">
      <h1 className="text-xl font-semibold">{t("int.title")}</h1>
      <p className="mt-1 mb-4 max-w-3xl text-sm text-zinc-600 dark:text-zinc-400">{t("int.intro")}</p>
      <div role="tablist" className="mb-4 flex gap-1 border-b border-zinc-200 dark:border-zinc-800">
        {tabs.map((x) => (
          <button
            key={x.id}
            role="tab"
            type="button"
            aria-selected={tab === x.id}
            onClick={() => setTab(x.id)}
            className="-mb-px flex items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-sm aria-selected:border-blue-600 aria-selected:font-medium"
          >
            <x.icon size={15} /> {t(`int.tabs.${x.id}`)}
          </button>
        ))}
      </div>
      {tab === "targets" && <TargetsTab />}
      {tab === "keys" && <KeysTab />}
      {tab === "webhooks" && <WebhooksTab />}
    </div>
  );
}

function Help({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <div className="mb-3 flex items-start justify-between gap-3">
      <p className="max-w-2xl text-sm text-zinc-600 dark:text-zinc-400">{children}</p>
      {action}
    </div>
  );
}
const Card = ({ children, testid }: { children: ReactNode; testid?: string }) => (
  <div data-testid={testid} className="space-y-2 rounded-lg bg-white p-4 shadow-sm dark:bg-zinc-900">
    {children}
  </div>
);
const Empty = () => {
  const { t } = useTranslation();
  return <p className="rounded-lg border border-dashed border-zinc-300 p-6 text-center text-sm text-zinc-500 dark:border-zinc-700">{t("int.none")}</p>;
};

async function copyText(text: string, ok: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast({ title: ok, tone: "ok" });
  } catch {
    /* insecure context: the text stays selectable */
  }
}

function OnceSecret({ title, hint, value, onClose }: { title: string; hint: string; value: string; onClose(): void }) {
  const { t } = useTranslation();
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={title}>
      <div className="space-y-3 text-sm">
        <p className="text-amber-700 dark:text-amber-300">{hint}</p>
        <Input readOnly value={value} aria-label={title} onFocus={(e) => e.currentTarget.select()} className="font-mono" />
        <div className="flex justify-end gap-2">
          <Button onClick={() => void copyText(value, t("int.copied"))}>
            <Copy size={14} /> {t("int.copy")}
          </Button>
          <Button variant="primary" onClick={onClose}>
            OK
          </Button>
        </div>
      </div>
    </Modal>
  );
}

const usePrinters = () => useQuery({ queryKey: ["printers"], queryFn: () => get<Page<Printer>>("/printers") });
const useTargets = () => useQuery({ queryKey: ["targets"], queryFn: () => get<Page<TargetInfo>>("/targets") });

// ------------------------------------------------------------------------------------------------ targets
function TargetsTab() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const targets = useTargets();
  const printers = usePrinters();
  const profiles = useQuery({ queryKey: ["media-profiles"], queryFn: () => get<Page<MediaProfile>>("/media-profiles") });
  const [editing, setEditing] = useState<TargetInfo | "new" | null>(null);
  const del = useMutation({
    mutationFn: (x: TargetInfo) => api("DELETE", `/targets/${x.id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["targets"] }),
  });
  const pname = (id: string) => printers.data?.items.find((p) => p.id === id)?.name ?? id;
  const items = targets.data?.items ?? [];
  return (
    <>
      <Help
        action={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <Plus size={16} /> {t("int.add")}
          </Button>
        }
      >
        {t("int.target.help")}
      </Help>
      <ErrorText error={targets.error ?? del.error} />
      {items.length === 0 && targets.isSuccess && <Empty />}
      <div className="grid gap-3 md:grid-cols-2">
        {items.map((x) => (
          <Card key={x.id} testid="target-card">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="font-medium">{x.name}</div>
                <code className="text-xs text-zinc-500">{x.slug}</code>
              </div>
              {x.mediaProfileId && <Badge state="queued">{profiles.data?.items.find((p) => p.id === x.mediaProfileId)?.name ?? x.mediaProfileId}</Badge>}
            </div>
            {x.description && <p className="text-sm text-zinc-600 dark:text-zinc-400">{x.description}</p>}
            <ol className="list-decimal pl-5 text-sm">
              {x.printerIds.map((id) => (
                <li key={id}>{pname(id)}</li>
              ))}
            </ol>
            <details className="text-xs">
              <summary className="cursor-pointer text-zinc-500">{t("int.target.example")}</summary>
              <pre className="mt-1 overflow-x-auto rounded bg-zinc-100 p-2 dark:bg-zinc-800">{`POST ${location.origin}/api/v1/print
Authorization: Bearer tw_…
{ "template": "<vorlage>", "target": "${x.slug}", "data": { … } }`}</pre>
            </details>
            <div className="flex gap-1.5">
              <Button onClick={() => setEditing(x)}>{t("int.edit")}</Button>
              <Button variant="danger" onClick={() => confirm(t("int.target.confirmDelete", { name: x.name })) && del.mutate(x)}>
                {t("int.delete")}
              </Button>
            </div>
          </Card>
        ))}
      </div>
      {editing && (
        <TargetDialog
          target={editing === "new" ? null : editing}
          printers={printers.data?.items ?? []}
          profiles={(profiles.data?.items ?? []).filter((p) => !p.archived)}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function TargetDialog({ target, printers, profiles, onClose }: { target: TargetInfo | null; printers: Printer[]; profiles: MediaProfile[]; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [name, setName] = useState(target?.name ?? "");
  const [slug, setSlug] = useState(target?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(!!target);
  const [description, setDescription] = useState(target?.description ?? "");
  const [profileId, setProfileId] = useState(target?.mediaProfileId ?? "");
  const [ids, setIds] = useState<string[]>(target?.printerIds ?? []);
  const save = useMutation({
    mutationFn: () => {
      const body = { name, slug, description: description || null, mediaProfileId: profileId || null, printerIds: ids };
      return target ? api("PATCH", `/targets/${target.id}`, body) : post("/targets", body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["targets"] });
      onClose();
    },
  });
  const slugify = (s: string) =>
    s
      .toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 63);
  const toggle = (id: string) => setIds((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]));
  const move = (i: number, d: -1 | 1) =>
    setIds((v) => {
      const n = [...v];
      const j = i + d;
      if (j < 0 || j >= n.length) return v;
      [n[i], n[j]] = [n[j]!, n[i]!];
      return n;
    });
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={target ? target.name : t("int.newTarget")}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label={t("int.name")}>
          <Input
            required
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (!slugTouched) setSlug(slugify(e.target.value));
            }}
          />
        </Field>
        <Field label={t("int.target.slug")} hint={t("int.target.slugHint")}>
          <Input
            required
            pattern="[a-z0-9][a-z0-9\-]{0,62}"
            value={slug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value);
            }}
            className="font-mono"
          />
        </Field>
        <Field label={t("int.target.description")}>
          <Input value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label={t("int.target.profile")} hint={t("int.target.profileHint")}>
          <Select value={profileId} onChange={(e) => setProfileId(e.target.value)}>
            <option value="">{t("int.target.anyProfile")}</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <fieldset className="space-y-1">
          <legend className="mb-1 text-sm font-medium">{t("int.target.printers")}</legend>
          {ids.map((id, i) => (
            <div key={id} className="flex items-center gap-2 rounded bg-zinc-100 px-2 py-1 text-sm dark:bg-zinc-800">
              <span className="w-4 text-zinc-500">{i + 1}.</span>
              <span className="flex-1">{printers.find((p) => p.id === id)?.name ?? id}</span>
              <Button variant="ghost" className="px-1.5 py-0.5" aria-label="↑" onClick={() => move(i, -1)}>↑</Button>
              <Button variant="ghost" className="px-1.5 py-0.5" aria-label="↓" onClick={() => move(i, 1)}>↓</Button>
              <Button variant="ghost" className="px-1.5 py-0.5" aria-label="×" onClick={() => toggle(id)}>×</Button>
            </div>
          ))}
          <div className="flex flex-wrap gap-1.5 pt-1">
            {printers
              .filter((p) => !ids.includes(p.id))
              .map((p) => (
                <Button key={p.id} onClick={() => toggle(p.id)}>
                  <Plus size={14} /> {p.name}
                </Button>
              ))}
          </div>
        </fieldset>
        <ErrorText error={save.error} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={!ids.length || save.isPending}>
            {t("int.save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------------ api keys
function KeysTab() {
  const { t, i18n: { language } } = useTranslation();
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: () => get<Page<ApiKeyInfo>>("/api-keys") });
  const targets = useTargets();
  const [editing, setEditing] = useState<ApiKeyInfo | "new" | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const revoke = useMutation({
    mutationFn: (k: ApiKeyInfo) => api("DELETE", `/api-keys/${k.id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["api-keys"] }),
  });
  const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(language) : t("int.never"));
  const items = [...(keys.data?.items ?? [])].sort((a, b) => Number(!!a.revokedAt) - Number(!!b.revokedAt));
  return (
    <>
      <Help
        action={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <Plus size={16} /> {t("int.add")}
          </Button>
        }
      >
        {t("int.key.help")}
      </Help>
      <ErrorText error={keys.error ?? revoke.error} />
      {items.length === 0 && keys.isSuccess && <Empty />}
      <div className="grid gap-3 md:grid-cols-2">
        {items.map((k) => (
          <Card key={k.id} testid="key-card">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className={k.revokedAt ? "font-medium text-zinc-400 line-through" : "font-medium"}>{k.name}</div>
                <code className="text-xs text-zinc-500">tw_{k.tokenPrefix}…</code>
              </div>
              <Badge state={k.revokedAt ? "canceled" : "ready"}>{k.revokedAt ? t("int.key.revoked") : t("int.key.active")}</Badge>
            </div>
            <div className="flex flex-wrap gap-1">
              {k.scopes.map((s) => (
                <span key={s} className="rounded bg-zinc-100 px-1.5 py-0.5 text-xs dark:bg-zinc-800">
                  {t(`int.key.scope.${s.replace(":", "_")}`, { defaultValue: s })}
                </span>
              ))}
              {k.confirmPrints && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">✓ {t("int.key.confirm").split("(")[0]}</span>}
            </div>
            {k.targetIds && (
              <p className="text-xs text-zinc-500">
                {t("int.key.targets")}: {k.targetIds.map((id) => targets.data?.items.find((x) => x.id === id)?.slug ?? id).join(", ")}
              </p>
            )}
            <p className="text-xs text-zinc-500">
              {t("int.key.lastUsed")}: {fmt(k.lastUsedAt)}
              {k.expiresAt && ` · ${t("int.key.expires").replace(/ \(.*\)/, "")}: ${fmt(k.expiresAt)}`}
            </p>
            {!k.revokedAt && (
              <div className="flex gap-1.5">
                <Button onClick={() => setEditing(k)}>{t("int.edit")}</Button>
                <Button variant="danger" onClick={() => confirm(t("int.key.confirmRevoke", { name: k.name })) && revoke.mutate(k)}>
                  {t("int.key.revoke")}
                </Button>
              </div>
            )}
          </Card>
        ))}
      </div>
      {editing && (
        <KeyDialog
          apiKey={editing === "new" ? null : editing}
          targets={targets.data?.items ?? []}
          onClose={() => setEditing(null)}
          onCreated={setToken}
        />
      )}
      {token && <OnceSecret title={t("int.key.tokenTitle")} hint={t("int.key.tokenOnce")} value={token} onClose={() => setToken(null)} />}
    </>
  );
}

function KeyDialog({ apiKey, targets, onClose, onCreated }: { apiKey: ApiKeyInfo | null; targets: TargetInfo[]; onClose(): void; onCreated(token: string): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [name, setName] = useState(apiKey?.name ?? "");
  const [scopes, setScopes] = useState<string[]>(apiKey?.scopes ?? ["print", "templates:read"]);
  const [targetIds, setTargetIds] = useState<string[]>(apiKey?.targetIds ?? []);
  const [confirmPrints, setConfirmPrints] = useState(apiKey?.confirmPrints ?? false);
  const [expires, setExpires] = useState(apiKey?.expiresAt?.slice(0, 10) ?? "");
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name,
        scopes,
        targetIds: targetIds.length ? targetIds : null,
        confirmPrints,
        expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : apiKey ? null : undefined,
      };
      return apiKey ? api("PATCH", `/api-keys/${apiKey.id}`, body) : post<{ token: string }>("/api-keys", body);
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["api-keys"] });
      onClose();
      if (!apiKey && r && typeof r === "object" && "token" in r) onCreated(String(r.token));
    },
  });
  const flip = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={apiKey ? apiKey.name : t("int.newKey")}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label={t("int.name")}>
          <Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="ERP, Home Assistant, …" />
        </Field>
        <fieldset>
          <legend className="mb-1 text-sm font-medium">{t("int.key.scopes")}</legend>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1">
            {SCOPES.map((s) => (
              <label key={s} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={scopes.includes(s)} onChange={() => flip(scopes, setScopes, s)} />
                {t(`int.key.scope.${s.replace(":", "_")}`)}
              </label>
            ))}
          </div>
        </fieldset>
        {targets.length > 0 && (
          <fieldset>
            <legend className="mb-1 text-sm font-medium">{t("int.key.targets")}</legend>
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              {targets.map((x) => (
                <label key={x.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={targetIds.includes(x.id)} onChange={() => flip(targetIds, setTargetIds, x.id)} />
                  {x.name}
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-zinc-500">{t("int.key.targetsHint")}</p>
          </fieldset>
        )}
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5" checked={confirmPrints} onChange={(e) => setConfirmPrints(e.target.checked)} />
          {t("int.key.confirm")}
        </label>
        <Field label={t("int.key.expires")}>
          <Input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
        </Field>
        <ErrorText error={save.error} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={!scopes.length || save.isPending}>
            {t("int.save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------------ webhooks
function WebhooksTab() {
  const { t, i18n: { language } } = useTranslation();
  const qc = useQueryClient();
  const hooks = useQuery({ queryKey: ["webhooks"], queryFn: () => get<Page<WebhookInfo>>("/webhooks") });
  const [editing, setEditing] = useState<WebhookInfo | "new" | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["webhooks"] });
  const act = useMutation({
    mutationFn: async ({ w, action }: { w: WebhookInfo; action: "test" | "rotate" | "delete" | "toggle" }) => {
      if (action === "delete") return api("DELETE", `/webhooks/${w.id}`);
      if (action === "toggle") return api("PATCH", `/webhooks/${w.id}`, { enabled: !w.enabled });
      if (action === "rotate") return setSecret((await post<{ secret: string }>(`/webhooks/${w.id}/rotate-secret`)).secret);
      const r = await post<{ ok: boolean; status?: number; error?: string }>(`/webhooks/${w.id}/test`);
      toast(r.ok ? { title: t("int.hook.testOk", { status: r.status }), tone: "ok" } : { title: t("int.hook.testFail", { error: r.error ?? r.status }), tone: "error" });
    },
    onSettled: refresh,
  });
  const fmt = (iso: string) => new Date(iso).toLocaleString(language);
  const items = hooks.data?.items ?? [];
  return (
    <>
      <Help
        action={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <Plus size={16} /> {t("int.add")}
          </Button>
        }
      >
        {t("int.hook.help")}
      </Help>
      <ErrorText error={hooks.error ?? act.error} />
      {items.length === 0 && hooks.isSuccess && <Empty />}
      <div className="space-y-3">
        {items.map((w) => (
          <Card key={w.id} testid="webhook-card">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-medium">{w.name}</div>
                <code className="block truncate text-xs text-zinc-500">{w.url}</code>
              </div>
              <div className="flex shrink-0 gap-1">
                {w.failedDeliveries > 0 && <Badge state="failed">{t("int.hook.failed", { n: w.failedDeliveries })}</Badge>}
                <Badge state={w.enabled ? "ready" : "offline"}>{w.enabled ? t("int.hook.enabled") : t("int.hook.paused")}</Badge>
              </div>
            </div>
            <p className="text-xs text-zinc-500">
              {w.events.includes("*") ? t("int.hook.all") : w.events.join(", ")}
              {w.lastDelivery && ` · ${t(`int.hook.state.${w.lastDelivery.state}`)} ${fmt(w.lastDelivery.createdAt)}`}
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Button onClick={() => act.mutate({ w, action: "test" })} disabled={act.isPending}>
                <Send size={14} /> {t("int.hook.test")}
              </Button>
              <Button onClick={() => setOpen(open === w.id ? null : w.id)}>{t("int.hook.deliveries")}</Button>
              <Button onClick={() => setEditing(w)}>{t("int.edit")}</Button>
              <Button onClick={() => act.mutate({ w, action: "toggle" })}>{w.enabled ? t("int.hook.pause") : t("int.hook.resume")}</Button>
              <Button onClick={() => confirm(t("int.hook.confirmRotate")) && act.mutate({ w, action: "rotate" })}>{t("int.hook.rotate")}</Button>
              <Button variant="danger" onClick={() => confirm(t("int.hook.confirmDelete", { name: w.name })) && act.mutate({ w, action: "delete" })}>
                {t("int.delete")}
              </Button>
            </div>
            {open === w.id && <Deliveries webhook={w} />}
          </Card>
        ))}
      </div>
      {editing && <WebhookDialog webhook={editing === "new" ? null : editing} onClose={() => setEditing(null)} onCreated={setSecret} />}
      {secret && <OnceSecret title={t("int.hook.secretTitle")} hint={t("int.hook.secretOnce")} value={secret} onClose={() => setSecret(null)} />}
    </>
  );
}

function Deliveries({ webhook }: { webhook: WebhookInfo }) {
  const { t, i18n: { language } } = useTranslation();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["webhooks", webhook.id, "deliveries"], queryFn: () => get<Page<Delivery>>(`/webhooks/${webhook.id}/deliveries?limit=50`), refetchInterval: 5000 });
  const re = useMutation({
    mutationFn: (d: Delivery) => post(`/webhooks/${webhook.id}/deliveries/${d.id}/redeliver`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["webhooks"] }),
  });
  const fmt = (iso: string) => new Date(iso).toLocaleString(language);
  if (!list.data?.items.length) return <p className="text-xs text-zinc-500">{t("int.none")}</p>;
  return (
    <table className="w-full text-xs">
      <tbody>
        {list.data.items.map((d) => (
          <tr key={d.id} className="border-t border-zinc-100 dark:border-zinc-800">
            <td className="py-1 pr-2 whitespace-nowrap">{fmt(d.createdAt)}</td>
            <td className="pr-2">{d.eventType}</td>
            <td className="pr-2">
              <Badge state={d.state === "delivered" ? "completed" : d.state === "failed" ? "failed" : "held"}>{t(`int.hook.state.${d.state}`)}</Badge>
            </td>
            <td className="pr-2 text-zinc-500">
              {d.responseStatus ?? d.error ?? ""}
              {d.state === "pending" && d.nextAttemptAt && ` · ${t("int.hook.nextTry", { at: fmt(d.nextAttemptAt) })}`}
            </td>
            <td className="text-right">
              {d.state !== "delivered" && (
                <Button variant="ghost" className="px-1.5 py-0.5 text-xs" onClick={() => re.mutate(d)}>
                  {t("int.hook.redeliver")}
                </Button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function WebhookDialog({ webhook, onClose, onCreated }: { webhook: WebhookInfo | null; onClose(): void; onCreated(secret: string): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [name, setName] = useState(webhook?.name ?? "");
  const [url, setUrl] = useState(webhook?.url ?? "");
  const [events, setEvents] = useState<string[]>(webhook?.events ?? ["job.updated"]);
  const all = events.includes("*");
  const save = useMutation({
    mutationFn: () => (webhook ? api("PATCH", `/webhooks/${webhook.id}`, { name, url, events }) : post<{ secret: string }>("/webhooks", { name, url, events })),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["webhooks"] });
      onClose();
      if (!webhook && r && typeof r === "object" && "secret" in r) onCreated(String(r.secret));
    },
  });
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={webhook ? webhook.name : t("int.newHook")}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label={t("int.name")}>
          <Input required value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label={t("int.hook.url")}>
          <Input required type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        </Field>
        <fieldset>
          <legend className="mb-1 text-sm font-medium">{t("int.hook.events")}</legend>
          <label className="mb-1 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={all} onChange={() => setEvents(all ? ["job.updated"] : ["*"])} />
            {t("int.hook.all")}
          </label>
          {!all && (
            <div className="grid grid-cols-2 gap-x-3 gap-y-1">
              {EVENTS.map((ev) => (
                <label key={ev} className="flex items-center gap-2 font-mono text-xs">
                  <input type="checkbox" checked={events.includes(ev)} onChange={() => setEvents(events.includes(ev) ? events.filter((x) => x !== ev) : [...events, ev])} />
                  {ev}
                </label>
              ))}
            </div>
          )}
        </fieldset>
        <ErrorText error={save.error} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={!events.length || save.isPending}>
            {t("int.save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
