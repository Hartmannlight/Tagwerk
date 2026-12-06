import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  api,
  get,
  post,
  type Job,
  type MediaProfile,
  type MediaRoll,
  type Page,
  type Printer,
} from "../lib/api.ts";
import { Button, ErrorText, Field, Input, Modal, Select } from "./ui.tsx";

/** Roll change (spec 10.6): take a roll from stock or create one from a profile; the old roll goes to stock or is marked empty. */
export function RollDialog({
  printer,
  open,
  onOpenChange,
}: {
  printer: Printer;
  open: boolean;
  onOpenChange(v: boolean): void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const profiles = useQuery({
    queryKey: ["media-profiles"],
    queryFn: () => get<Page<MediaProfile>>("/media-profiles"),
    enabled: open,
  });
  const stock = useQuery({
    queryKey: ["media-rolls", "stock"],
    queryFn: () => get<Page<MediaRoll>>("/media-rolls?status=stock"),
    enabled: open,
  });
  const [mode, setMode] = useState<"new" | "stock">("new");
  const [profileId, setProfileId] = useState("");
  const [rollId, setRollId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [prev, setPrev] = useState<"stock" | "empty">("stock");
  const items = (profiles.data?.items ?? []).filter((p) => !p.archived);
  const pid = profileId || items[0]?.id || "";
  const profile = items.find((p) => p.id === pid);
  const m = useMutation({
    mutationFn: () =>
      api<Printer>("PUT", `/printers/${printer.id}/roll`, {
        ...(mode === "stock"
          ? { rollId }
          : { newRoll: { profileId: pid, ...(quantity ? { quantity: Number(quantity) } : {}) } }),
        ...(printer.loadedRoll ? { previousRollState: prev } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["printers"] });
      void qc.invalidateQueries({ queryKey: ["media-rolls"] });
      onOpenChange(false);
    },
  });
  const stockItems = stock.data?.items ?? [];
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={`${t("printers.rollDialog")} – ${printer.name}`}>
      <div className="space-y-3">
        <div className="flex gap-2">
          <Button variant={mode === "new" ? "primary" : "default"} onClick={() => setMode("new")}>
            {t("printers.newRoll")}
          </Button>
          <Button
            variant={mode === "stock" ? "primary" : "default"}
            onClick={() => setMode("stock")}
            disabled={stockItems.length === 0}
          >
            {t("printers.fromStock")}
          </Button>
        </div>
        {mode === "new" ? (
          <>
            <Field label={t("printers.profile")}>
              <Select value={pid} onChange={(e) => setProfileId(e.target.value)}>
                {items.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t("printers.quantity")}>
              <Input
                type="number"
                min={1}
                placeholder={String(profile?.labelsPerRoll ?? "")}
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
              />
            </Field>
          </>
        ) : (
          <Field label={t("printers.fromStock")}>
            <Select value={rollId} onChange={(e) => setRollId(e.target.value)}>
              <option value="">–</option>
              {stockItems.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label} ({t("printers.remaining", { n: r.remainingQuantity })})
                </option>
              ))}
            </Select>
          </Field>
        )}
        {printer.loadedRoll && (
          <Field label={`${t("printers.oldRoll")}: ${printer.loadedRoll.label}`}>
            <Select value={prev} onChange={(e) => setPrev(e.target.value as "stock" | "empty")}>
              <option value="stock">{t("printers.toStock")}</option>
              <option value="empty">{t("printers.toEmpty")}</option>
            </Select>
          </Field>
        )}
        <ErrorText error={m.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
          <Button
            variant="primary"
            disabled={m.isPending || (mode === "stock" ? !rollId : !pid)}
            onClick={() => m.mutate()}
          >
            {t("printers.load")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Hold resolution directly where the job was started (spec 10.2 item 6). */
export function HoldDialog({ job, onClose }: { job: Job | null; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: (a: { kind: "release"; policy?: "fit" | "fill" | "ignore" } | { kind: "cancel" }) =>
      a.kind === "cancel"
        ? post<Job>(`/jobs/${job!.id}/cancel`)
        : post<Job>(`/jobs/${job!.id}/release`, { confirm: true, ...(a.policy ? { policy: a.policy } : {}) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["jobs"] });
      onClose();
    },
  });
  if (!job) return null;
  const d = (job.holdDetails ?? {}) as Record<string, number | null>;
  const text =
    job.holdReason === "media_mismatch"
      ? t("hold.media_mismatch", {
          lw: d.labelWidthMm,
          lh: d.labelHeightMm,
          mw: d.mediaWidthMm,
          ml: d.mediaLengthMm ?? "∞",
        })
      : job.holdReason === "label_limit"
        ? t("hold.label_limit", { n: d.labelCount })
        : job.holdReason
          ? t(`hold.${job.holdReason}`, { defaultValue: job.holdReason })
          : "";
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={`${t("hold.title")}: ${job.title}`}>
      <p className="mb-4 text-sm">{text}</p>
      <ErrorText error={act.error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="danger" onClick={() => act.mutate({ kind: "cancel" })} disabled={act.isPending}>
          {t("hold.cancelJob")}
        </Button>
        {job.holdReason === "media_mismatch" ? (
          <>
            <Button onClick={() => act.mutate({ kind: "release", policy: "fill" })} disabled={act.isPending}>
              {t("hold.fill")}
            </Button>
            <Button
              variant="primary"
              onClick={() => act.mutate({ kind: "release", policy: "fit" })}
              disabled={act.isPending}
            >
              {t("hold.fit")}
            </Button>
          </>
        ) : job.holdReason !== "printer_disabled" ? (
          <Button variant="primary" onClick={() => act.mutate({ kind: "release" })} disabled={act.isPending}>
            {t("hold.release")}
          </Button>
        ) : null}
      </div>
    </Modal>
  );
}
