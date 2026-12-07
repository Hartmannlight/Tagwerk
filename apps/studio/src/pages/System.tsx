// System (spec 10 "/admin", 13.5): backup download and how to restore.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DatabaseBackup, Download } from "lucide-react";
import i18n from "../lib/i18n.ts";
import { ApiError } from "../lib/api.ts";
import { Button, ErrorText } from "../components/ui.tsx";

const strings = (de: boolean) => ({
  title: "System",
  backup: de ? "Sicherung" : "Backup",
  backupText: de
    ? "Die Sicherung enthält Datenbank (Vorlagen, Aufträge, Drucker, Benutzer, Zähler), alle Etiketten-Bilder und Schriften sowie den Schlüssel für Webhook-Geheimnisse. Sie wird im laufenden Betrieb erstellt."
    : "The backup contains the database (templates, jobs, printers, users, counters), all label images and fonts, and the key for webhook secrets. It is created while the hub keeps running.",
  download: de ? "Sicherung herunterladen" : "Download backup",
  working: de ? "Wird erstellt …" : "Creating …",
  secretHint: de
    ? "Die Datei enthält Geheimnisse – sicher aufbewahren."
    : "The file contains secrets – keep it safe.",
  restore: de ? "Wiederherstellen" : "Restore",
  restoreText: de
    ? "Hub stoppen, dann im Container bzw. auf dem Server ausführen (überschreibt vorhandene Daten nur mit --force):"
    : "Stop the hub, then run in the container or on the server (overwrites existing data only with --force):",
});
for (const lang of ["de", "en"]) i18n.addResourceBundle(lang, "translation", { sys: strings(lang === "de") }, true, false);

export function SystemPage() {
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
    <div className="mx-auto max-w-3xl space-y-4 p-3 md:p-6">
      <h1 className="text-xl font-semibold">{t("sys.title")}</h1>
      <section className="space-y-3 rounded-lg bg-white p-4 shadow-sm dark:bg-zinc-900">
        <h2 className="flex items-center gap-2 font-medium">
          <DatabaseBackup size={18} /> {t("sys.backup")}
        </h2>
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
docker run --rm -v tagwerk-data:/data -v "$PWD:/backup" ghcr.io/hartmannlight/tagwerk \
  node apps/hub/src/cli.ts restore --in /backup/tagwerk-backup-….tar.zst --force
docker start tagwerk`}</pre>
      </section>
    </div>
  );
}
