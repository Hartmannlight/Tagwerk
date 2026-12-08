// System (spec 10.9 "/admin"): users, kiosk releases (D-172), audit log, backup download and how to restore.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DatabaseBackup, Download, MonitorSmartphone, ScrollText, UserPlus, Users } from "lucide-react";
import i18n from "../lib/i18n.ts";
import { api, ApiError, get, post, type Page, type Printer, type User } from "../lib/api.ts";
import { Button, ErrorText, Field, Input, Modal, Select } from "../components/ui.tsx";
import type { TemplateMetaDto } from "./Templates.tsx";

const strings = (de: boolean) => ({
  title: "System",
  backup: de ? "Sicherung" : "Backup",
  backupText: de
    ? "Die Sicherung enthält Datenbank (Vorlagen, Aufträge, Drucker, Benutzer, Zähler), alle Etiketten-Bilder und Schriften sowie den Schlüssel für Webhook-Geheimnisse. Sie wird im laufenden Betrieb erstellt."
    : "The backup contains the database (templates, jobs, printers, users, counters), all label images and fonts, and the key for webhook secrets. It is created while the hub keeps running.",
  download: de ? "Sicherung herunterladen" : "Download backup",
  working: de ? "Wird erstellt …" : "Creating …",
  secretHint: de ? "Die Datei enthält Geheimnisse – sicher aufbewahren." : "The file contains secrets – keep it safe.",
  restore: de ? "Wiederherstellen" : "Restore",
  restoreText: de
    ? "Hub stoppen, dann im Container bzw. auf dem Server ausführen (überschreibt vorhandene Daten nur mit --force):"
    : "Stop the hub, then run in the container or on the server (overwrites existing data only with --force):",
  users: de ? "Benutzer" : "Users",
  newUser: de ? "Neuer Benutzer" : "New user",
  username: de ? "Benutzername" : "Username",
  displayName: de ? "Anzeigename" : "Display name",
  password: de ? "Passwort" : "Password",
  newPassword: de ? "Neues Passwort" : "New password",
  role: de ? "Rolle" : "Role",
  roles: {
    admin: de ? "Admin – alles" : "Admin – everything",
    designer: de ? "Gestalter – Vorlagen und alle Aufträge" : "Designer – templates and all jobs",
    operator: de ? "Bediener – drucken, Rolle wechseln" : "Operator – print, change rolls",
    kiosk: de ? "Kiosk – nur freigegebene Drucker/Vorlagen" : "Kiosk – released printers/templates only",
  },
  lastLogin: de ? "Letzte Anmeldung" : "Last sign-in",
  never: de ? "nie" : "never",
  disabled: de ? "deaktiviert" : "disabled",
  disable: de ? "Deaktivieren" : "Disable",
  enable: de ? "Aktivieren" : "Enable",
  resetPassword: de ? "Passwort zurücksetzen" : "Reset password",
  resetHint: de ? "Alle Sitzungen des Benutzers werden beendet." : "All sessions of the user are ended.",
  showDisabled: de ? "Deaktivierte zeigen" : "Show disabled",
  save: de ? "Speichern" : "Save",
  create: de ? "Anlegen" : "Create",
  kiosk: "Kiosk",
  kioskText: de
    ? "Kiosk-Benutzer sehen eine Vollbild-Druckseite ohne Navigation und drucken nur auf diesen Druckern und nur diese Vorlagen. Ohne ausgewählte Vorlage sind die Schnellformate freigegeben."
    : "Kiosk users see a full-screen print page without navigation and print only on these printers and only these templates. Without a selected template the quick formats are released.",
  kioskPrinters: de ? "Freigegebene Drucker" : "Released printers",
  kioskTemplates: de ? "Freigegebene Vorlagen" : "Released templates",
  openKiosk: de ? "Kiosk öffnen" : "Open kiosk",
  audit: de ? "Audit-Log" : "Audit log",
  auditFilter: de ? "Aktion beginnt mit … (z. B. user.)" : "Action starts with … (e.g. user.)",
  when: de ? "Zeit" : "Time",
  who: de ? "Wer" : "Who",
  what: de ? "Aktion" : "Action",
  details: "Details",
  more: de ? "Mehr laden" : "Load more",
});
for (const lang of ["de", "en"]) i18n.addResourceBundle(lang, "translation", { sys: strings(lang === "de") }, true, false);

type AdminUser = User & { disabled: boolean; createdAt: string; lastLoginAt: string | null; sso?: boolean };
const ROLES = ["admin", "designer", "operator", "kiosk"] as const;

export function SystemPage() {
  const { t } = useTranslation();
  return (
    <div className="mx-auto max-w-4xl space-y-4 p-3 md:p-6">
      <h1 className="text-xl font-semibold">{t("sys.title")}</h1>
      <UsersSection />
      <KioskSection />
      <AuditSection />
      <BackupSection />
    </div>
  );
}

function Section({ icon, title, children, testId }: { icon: React.ReactNode; title: string; children: React.ReactNode; testId?: string }) {
  return (
    <section className="space-y-3 rounded-lg bg-white p-4 shadow-sm dark:bg-zinc-900" data-testid={testId}>
      <h2 className="flex items-center gap-2 font-medium">
        {icon} {title}
      </h2>
      {children}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------ users
function UsersSection() {
  const { t, i18n: i } = useTranslation();
  const qc = useQueryClient();
  const [showDisabled, setShowDisabled] = useState(false);
  const [creating, setCreating] = useState(false);
  const [resetFor, setResetFor] = useState<AdminUser | null>(null);
  const users = useQuery({
    queryKey: ["users", showDisabled],
    queryFn: () => get<Page<AdminUser>>(`/users${showDisabled ? "?includeDisabled=true" : ""}`),
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api<AdminUser>("PATCH", `/users/${id}`, body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["users"] }),
  });
  const fmt = new Intl.DateTimeFormat(i.language, { dateStyle: "short", timeStyle: "short" });
  return (
    <Section icon={<Users size={18} />} title={t("sys.users")} testId="users-section">
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => setCreating(true)}>
          <UserPlus size={15} /> {t("sys.newUser")}
        </Button>
        <label className="flex items-center gap-1.5 text-sm">
          <input type="checkbox" checked={showDisabled} onChange={(e) => setShowDisabled(e.target.checked)} /> {t("sys.showDisabled")}
        </label>
      </div>
      <ErrorText error={users.error ?? patch.error} />
      <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
        {(users.data?.items ?? []).map((u) => (
          <li key={u.id} className="flex flex-wrap items-center gap-3 py-2" data-testid="user-row">
            <div className="min-w-0 flex-1">
              <div className={`truncate font-medium ${u.disabled ? "text-zinc-400 line-through" : ""}`}>
                {u.displayName} <span className="font-mono text-xs text-zinc-500">{u.username}</span>
              </div>
              <div className="text-xs text-zinc-500">
                {t("sys.lastLogin")}: {u.lastLoginAt ? fmt.format(new Date(u.lastLoginAt)) : t("sys.never")}
                {u.sso && <span className="ml-2 rounded bg-zinc-100 px-1 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">SSO</span>}
                {u.disabled && <span className="ml-2 text-red-600">{t("sys.disabled")}</span>}
              </div>
            </div>
            <Select
              aria-label={`${t("sys.role")} ${u.username}`}
              className="!w-auto"
              value={u.role}
              onChange={(e) => patch.mutate({ id: u.id, body: { role: e.target.value } })}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {t(`sys.roles.${r}`)}
                </option>
              ))}
            </Select>
            {!u.sso && <Button onClick={() => setResetFor(u)}>{t("sys.resetPassword")}</Button>}
            <Button variant={u.disabled ? "default" : "danger"} onClick={() => patch.mutate({ id: u.id, body: { disabled: !u.disabled } })}>
              {u.disabled ? t("sys.enable") : t("sys.disable")}
            </Button>
          </li>
        ))}
      </ul>
      <NewUserDialog open={creating} onClose={() => setCreating(false)} />
      <ResetPasswordDialog user={resetFor} onClose={() => setResetFor(null)} />
    </Section>
  );
}

function NewUserDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [form, setForm] = useState({ username: "", displayName: "", password: "", role: "operator" as AdminUser["role"] });
  const create = useMutation({
    mutationFn: () => post<AdminUser>("/users", form),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["users"] });
      setForm({ username: "", displayName: "", password: "", role: "operator" });
      onClose();
    },
  });
  return (
    <Modal open={open} onOpenChange={(v) => !v && onClose()} title={t("sys.newUser")}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label={t("sys.username")}>
          <Input value={form.username} autoComplete="off" onChange={(e) => setForm({ ...form, username: e.target.value })} required />
        </Field>
        <Field label={t("sys.displayName")}>
          <Input value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
        </Field>
        <Field label={t("sys.password")}>
          <Input type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
        </Field>
        <Field label={t("sys.role")}>
          <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as AdminUser["role"] })}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {t(`sys.roles.${r}`)}
              </option>
            ))}
          </Select>
        </Field>
        <ErrorText error={create.error} />
        <Button type="submit" variant="primary" disabled={create.isPending}>
          {t("sys.create")}
        </Button>
      </form>
    </Modal>
  );
}

function ResetPasswordDialog({ user, onClose }: { user: AdminUser | null; onClose(): void }) {
  const { t } = useTranslation();
  const [pw, setPw] = useState("");
  const reset = useMutation({
    mutationFn: () => api("PATCH", `/users/${user!.id}`, { password: pw }),
    onSuccess: () => {
      setPw("");
      onClose();
    },
  });
  return (
    <Modal open={!!user} onOpenChange={(v) => !v && onClose()} title={`${t("sys.resetPassword")}: ${user?.username ?? ""}`}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          reset.mutate();
        }}
      >
        <Field label={t("sys.newPassword")} hint={t("sys.resetHint")}>
          <Input type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} required />
        </Field>
        <ErrorText error={reset.error} />
        <Button type="submit" variant="primary" disabled={reset.isPending}>
          {t("sys.save")}
        </Button>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------------ kiosk (D-172)
interface KioskSettings {
  kioskPrinterIds: string[];
  kioskTemplateIds: string[];
}

function KioskSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => get<KioskSettings>("/settings") });
  const printers = useQuery({ queryKey: ["printers"], queryFn: () => get<Page<Printer>>("/printers") });
  const templates = useQuery({ queryKey: ["templates", "kiosk-pick"], queryFn: () => get<{ items: TemplateMetaDto[] }>("/templates") });
  const save = useMutation({
    mutationFn: (body: Partial<KioskSettings>) => api("PATCH", "/settings", body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["settings"] }),
  });
  const s = settings.data;
  if (!s) return null;
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const tpls = (templates.data?.items ?? []).filter((x) => !x.archived && x.kind !== "component");
  return (
    <Section icon={<MonitorSmartphone size={18} />} title={t("sys.kiosk")} testId="kiosk-section">
      <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("sys.kioskText")}</p>
      <ErrorText error={save.error} />
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <h3 className="mb-1 text-sm font-medium">{t("sys.kioskPrinters")}</h3>
          <ul className="space-y-1 text-sm">
            {(printers.data?.items ?? []).map((p) => (
              <li key={p.id} className="flex items-center gap-2">
                <label className="flex flex-1 items-center gap-1.5">
                  <input type="checkbox" checked={s.kioskPrinterIds.includes(p.id)} onChange={() => save.mutate({ kioskPrinterIds: toggle(s.kioskPrinterIds, p.id) })} />
                  {p.name}
                </label>
                {s.kioskPrinterIds.includes(p.id) && (
                  <a className="text-xs text-blue-700 hover:underline dark:text-blue-300" href={`/kiosk/${p.id}`}>
                    {t("sys.openKiosk")}
                  </a>
                )}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h3 className="mb-1 text-sm font-medium">{t("sys.kioskTemplates")}</h3>
          <ul className="max-h-64 space-y-1 overflow-y-auto text-sm">
            {tpls.map((x) => (
              <li key={x.id}>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={s.kioskTemplateIds.includes(x.id)} onChange={() => save.mutate({ kioskTemplateIds: toggle(s.kioskTemplateIds, x.id) })} />
                  {x.name}
                  {x.kind === "quickformat" && <span className="text-xs text-zinc-400">⚡</span>}
                </label>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ audit
interface AuditEntry {
  id: string;
  at: string;
  actorType: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown>;
  ip: string | null;
}

function AuditSection() {
  const { t, i18n: i } = useTranslation();
  const [action, setAction] = useState("");
  const q = useInfiniteQuery({
    queryKey: ["audit", action],
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      get<Page<AuditEntry>>(`/audit?limit=50${action ? `&action=${encodeURIComponent(action)}` : ""}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const fmt = new Intl.DateTimeFormat(i.language, { dateStyle: "short", timeStyle: "medium" });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Section icon={<ScrollText size={18} />} title={t("sys.audit")} testId="audit-section">
      <Input aria-label={t("sys.auditFilter")} placeholder={t("sys.auditFilter")} value={action} onChange={(e) => setAction(e.target.value.trim())} />
      <ErrorText error={q.error} />
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-zinc-500">
              <th className="py-1 pr-2 font-normal">{t("sys.when")}</th>
              <th className="pr-2 font-normal">{t("sys.who")}</th>
              <th className="pr-2 font-normal">{t("sys.what")}</th>
              <th className="font-normal">{t("sys.details")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-zinc-100 align-top dark:border-zinc-800" data-testid="audit-row">
                <td className="py-1 pr-2 whitespace-nowrap">{fmt.format(new Date(r.at))}</td>
                <td className="pr-2 whitespace-nowrap">{r.actorName ?? r.actorType}</td>
                <td className="pr-2 font-mono whitespace-nowrap">{r.action}</td>
                <td className="font-mono break-all text-zinc-500">
                  {[r.entityId, Object.keys(r.details ?? {}).length ? JSON.stringify(r.details) : ""].filter(Boolean).join(" ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {q.hasNextPage && (
        <Button onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
          {t("sys.more")}
        </Button>
      )}
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ backup
function BackupSection() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function download() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/backup", { method: "POST", headers: { "X-Tagwerk-CSRF": "1" }, credentials: "same-origin" });
      if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))) as Record<string, unknown>);
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "tagwerk-backup.tar.zst";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section icon={<DatabaseBackup size={18} />} title={t("sys.backup")}>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("sys.backupText")}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={() => void download()} disabled={busy}>
          <Download size={16} /> {busy ? t("sys.working") : t("sys.download")}
        </Button>
        <span className="text-xs text-amber-700 dark:text-amber-300">{t("sys.secretHint")}</span>
      </div>
      <ErrorText error={error} />
      <h3 className="pt-2 text-sm font-medium">{t("sys.restore")}</h3>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("sys.restoreText")}</p>
      <pre className="overflow-x-auto rounded bg-zinc-100 p-2 text-xs dark:bg-zinc-800">{`docker stop tagwerk
docker run --rm -v tagwerk-data:/data -v "$PWD:/backup" ghcr.io/hartmannlight/tagwerk \\
  tagwerk-hub restore --in /backup/tagwerk-backup-….tar.zst --force
docker start tagwerk`}</pre>
    </Section>
  );
}
