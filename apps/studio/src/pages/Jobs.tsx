import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { get, post, type Job, type JobDetail, type Page } from "../lib/api.ts";
import { Badge, Button, ErrorText, Modal } from "../components/ui.tsx";
import { HoldDialog } from "../components/Dialogs.tsx";

export function JobsPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const jobs = useQuery({ queryKey: ["jobs", "all"], queryFn: () => get<Page<Job>>("/jobs?limit=100") });
  const [openId, setOpenId] = useState<string | null>(null);
  const [held, setHeld] = useState<Job | null>(null);
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "retry" | "cancel" | "reprint" }) =>
      post<Job>(`/jobs/${id}/${action}`, action === "reprint" ? { confirm: true } : {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["jobs"] }),
  });
  const fmt = new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "medium" });
  const items = jobs.data?.items ?? [];

  return (
    <div className="mx-auto max-w-5xl p-3 md:p-6">
      <h1 className="mb-4 text-xl font-semibold">{t("jobs.title")}</h1>
      {items.length === 0 && !jobs.isLoading && <p className="text-sm text-zinc-500">{t("jobs.empty")}</p>}
      <ErrorText error={jobs.error ?? act.error} />
      <ul className="divide-y divide-zinc-200 rounded-lg bg-white shadow-sm dark:divide-zinc-800 dark:bg-zinc-900">
        {items.map((j) => (
          <li key={j.id} className="flex flex-wrap items-center gap-3 p-3" data-testid="job-row">
            <button type="button" onClick={() => setOpenId(j.id)} className="min-w-0 flex-1 text-left">
              <div className="truncate font-medium">{j.title}</div>
              <div className="text-xs text-zinc-500">
                {fmt.format(new Date(j.createdAt))} · {j.printer.name} · {j.source} · {j.labelsDone}/
                {j.labelCount} {t("jobs.labels")}
              </div>
              {j.state === "unknown" && (
                <div className="text-xs text-amber-700 dark:text-amber-300">{t("jobs.unknownHint")}</div>
              )}
              {j.errorMessage && j.state !== "unknown" && (
                <div className="text-xs text-red-600">{j.errorMessage}</div>
              )}
            </button>
            <Badge state={j.state}>{t(`state.${j.state}`)}</Badge>
            <div className="flex gap-1">
              {j.state === "held" && <Button onClick={() => setHeld(j)}>{t("jobs.release")}</Button>}
              {(j.state === "failed" || j.state === "unknown") && (
                <Button onClick={() => act.mutate({ id: j.id, action: "retry" })}>{t("jobs.retry")}</Button>
              )}
              {j.hasArtifact && ["completed", "failed", "unknown", "canceled"].includes(j.state) && (
                <Button onClick={() => act.mutate({ id: j.id, action: "reprint" })}>
                  {t("jobs.reprint")}
                </Button>
              )}
              {["held", "queued", "rendering", "ready", "dispatched", "printing"].includes(j.state) && (
                <Button variant="danger" onClick={() => act.mutate({ id: j.id, action: "cancel" })}>
                  {t("jobs.cancel")}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {openId && <JobDetailDialog id={openId} onClose={() => setOpenId(null)} />}
      <HoldDialog job={held} onClose={() => setHeld(null)} />
    </div>
  );
}

function JobDetailDialog({ id, onClose }: { id: string; onClose(): void }) {
  const { t } = useTranslation();
  const job = useQuery({ queryKey: ["job", id], queryFn: () => get<JobDetail>(`/jobs/${id}`) });
  const j = job.data;
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={j?.title ?? id}>
      {j && (
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-2">
            <Badge state={j.state}>{t(`state.${j.state}`)}</Badge>
            <span className="text-zinc-500">{j.id}</span>
          </div>
          <div className="flex max-h-72 flex-wrap gap-2 overflow-auto">
            {j.labels.slice(0, 50).map((l) => (
              <img
                key={l.index}
                src={l.url}
                alt={`#${l.index + 1}`}
                className="max-h-28 border border-zinc-300 bg-white"
                style={{ imageRendering: "pixelated" }}
              />
            ))}
          </div>
          {j.diagnostics.length > 0 && (
            <ul className="text-xs text-amber-700">
              {j.diagnostics.map((d, i) => (
                <li key={i}>{d.message}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}
