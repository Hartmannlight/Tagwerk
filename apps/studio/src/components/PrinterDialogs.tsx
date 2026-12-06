// Printer detail dialogs (spec 10.6): "Kalibrierung" (software offset with calibration pattern, output rotation,
// auto-rotate direction) and "Erweitert" (capability overrides, label limit, mismatch policy, identity).
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { calibrationDocument } from "@tagwerk/label-format";
import { api, newIdempotencyKey, post, type Job, type Printer } from "../lib/api.ts";
import { toast } from "../lib/toast.ts";
import { Button, ErrorText, Field, Input, Modal, Select } from "./ui.tsx";

const num = (s: string) => Number(s.replace(",", "."));

export function CalibrationDialog({ printer, onClose }: { printer: Printer; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [x, setX] = useState(String(printer.calibrationOffsetXMm ?? 0));
  const [y, setY] = useState(String(printer.calibrationOffsetYMm ?? 0));
  const [rotation, setRotation] = useState(String(printer.outputRotation ?? 0));
  const [autoRotate, setAutoRotate] = useState(printer.autoRotateDirection ?? "cw");
  const valid = [x, y].every((v) => Number.isFinite(num(v)) && Math.abs(num(v)) <= 20);
  const roll = printer.loadedRoll?.profile;

  const save = useMutation({
    mutationFn: () =>
      api<Printer>("PATCH", `/printers/${printer.id}`, {
        calibrationOffsetXMm: num(x),
        calibrationOffsetYMm: num(y),
        outputRotation: Number(rotation),
        autoRotateDirection: autoRotate,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["printers"] }),
  });
  const pattern = useMutation({
    mutationFn: async () => {
      if (!roll) throw new Error(t("calibration.needRoll"));
      await save.mutateAsync();
      const lengthMm = roll.lengthMm ?? 30;
      return post<Job>(
        "/print",
        {
          document: calibrationDocument(roll.widthMm, lengthMm, { xMm: num(x), yMm: num(y) }),
          data: {},
          printer: printer.id,
          copies: 1,
          source: "studio",
          title: t("calibration.pattern"),
        },
        { "Idempotency-Key": newIdempotencyKey() },
      );
    },
    onSuccess: () => toast({ title: t("calibration.pattern"), body: t("calibration.sent"), tone: "ok" }),
  });

  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={`${t("calibration.title")} – ${printer.name}`}>
      <div className="space-y-3">
        <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("calibration.help")}</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("calibration.offsetX")} hint={t("calibration.hintX")}>
            <Input
              inputMode="decimal"
              value={x}
              onChange={(e) => setX(e.target.value)}
              aria-label={t("calibration.offsetX")}
            />
          </Field>
          <Field label={t("calibration.offsetY")} hint={t("calibration.hintY")}>
            <Input
              inputMode="decimal"
              value={y}
              onChange={(e) => setY(e.target.value)}
              aria-label={t("calibration.offsetY")}
            />
          </Field>
          <Field label={t("calibration.rotation")}>
            <Select value={rotation} onChange={(e) => setRotation(e.target.value)}>
              {[0, 90, 180, 270].map((r) => (
                <option key={r} value={r}>
                  {r}°
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("calibration.autoRotate")}>
            <Select value={autoRotate} onChange={(e) => setAutoRotate(e.target.value as "cw" | "ccw")}>
              <option value="cw">{t("calibration.cw")}</option>
              <option value="ccw">{t("calibration.ccw")}</option>
            </Select>
          </Field>
        </div>
        <ErrorText error={save.error ?? pattern.error} />
        <div className="flex flex-wrap justify-between gap-2">
          <Button
            disabled={!valid || pattern.isPending || !printer.online}
            onClick={() => pattern.mutate()}
            title={roll ? undefined : t("calibration.needRoll")}
          >
            {t("calibration.printPattern")}
          </Button>
          <div className="flex gap-2">
            <Button onClick={onClose}>{t("common.cancel")}</Button>
            <Button
              variant="primary"
              disabled={!valid || save.isPending}
              onClick={() => save.mutate(undefined, { onSuccess: onClose })}
            >
              {t("common.save")}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

type Tri = "auto" | "yes" | "no";
const triOf = (v: unknown): Tri => (v === true ? "yes" : v === false ? "no" : "auto");
const BOOL_CAPS = ["thermalTransfer", "cutter", "peeler"] as const;

export function AdvancedDialog({ printer, onClose }: { printer: Printer; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const o = printer.capabilityOverrides ?? {};
  const [width, setWidth] = useState(o.printWidthDots != null ? String(o.printWidthDots) : "");
  const [align, setAlign] = useState<string>(
    typeof o.mediaAlignment === "string" ? o.mediaAlignment : "auto",
  );
  const [bools, setBools] = useState<Record<string, Tri>>(
    Object.fromEntries(BOOL_CAPS.map((k) => [k, triOf(o[k])])),
  );
  const [limit, setLimit] = useState(printer.maxLabelsPerJob != null ? String(printer.maxLabelsPerJob) : "");
  const [policy, setPolicy] = useState(printer.mismatchPolicy ?? "hold");

  const save = useMutation({
    mutationFn: () => {
      const overrides: Record<string, unknown> = {};
      if (width.trim()) overrides.printWidthDots = Math.round(num(width));
      if (align !== "auto") overrides.mediaAlignment = align;
      for (const k of BOOL_CAPS) if (bools[k] !== "auto") overrides[k] = bools[k] === "yes";
      return api<Printer>("PATCH", `/printers/${printer.id}`, {
        capabilityOverrides: Object.keys(overrides).length ? overrides : null,
        maxLabelsPerJob: limit.trim() ? Math.round(num(limit)) : null,
        mismatchPolicy: policy,
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["printers"] });
      onClose();
    },
  });
  const detected = (k: string) => {
    const v = (printer.detectedCapabilities ?? printer.capabilities)[k];
    return t("advanced.detected", {
      v: typeof v === "boolean" ? (v ? t("advanced.yes") : t("advanced.no")) : String(v ?? "–"),
    });
  };

  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={`${t("advanced.title")} – ${printer.name}`}>
      <div className="space-y-3">
        <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
          <h3 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase">
            {t("advanced.overrides")}
          </h3>
          <Field label={t("advanced.printWidthDots")} hint={detected("printWidthDots")}>
            <Input
              inputMode="numeric"
              placeholder={t("advanced.auto")}
              value={width}
              onChange={(e) => setWidth(e.target.value)}
            />
          </Field>
          <Field label={t("advanced.mediaAlignment")} hint={detected("mediaAlignment")}>
            <Select value={align} onChange={(e) => setAlign(e.target.value)}>
              <option value="auto">{t("advanced.auto")}</option>
              <option value="left">{t("advanced.left")}</option>
              <option value="center">{t("advanced.center")}</option>
            </Select>
          </Field>
          {BOOL_CAPS.map((k) => (
            <Field key={k} label={t(`advanced.${k}`)} hint={detected(k)}>
              <Select value={bools[k]} onChange={(e) => setBools({ ...bools, [k]: e.target.value as Tri })}>
                <option value="auto">{t("advanced.auto")}</option>
                <option value="yes">{t("advanced.yes")}</option>
                <option value="no">{t("advanced.no")}</option>
              </Select>
            </Field>
          ))}
          <h3 className="pt-2 text-xs font-semibold tracking-wide text-zinc-500 uppercase">
            {t("advanced.jobs")}
          </h3>
          <Field label={t("advanced.labelLimit")} hint={t("advanced.labelLimitHint")}>
            <Input
              inputMode="numeric"
              placeholder={t("advanced.default")}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />
          </Field>
          <Field label={t("advanced.mismatchPolicy")}>
            <Select
              value={policy}
              onChange={(e) => setPolicy(e.target.value as Printer["mismatchPolicy"] & string)}
            >
              {(["hold", "fit", "fill", "ignore"] as const).map((p) => (
                <option key={p} value={p}>
                  {t(`advanced.policy.${p}`)}
                </option>
              ))}
            </Select>
          </Field>
          <h3 className="pt-2 text-xs font-semibold tracking-wide text-zinc-500 uppercase">
            {t("advanced.identity")}
          </h3>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-sm">
            <dt className="text-zinc-500">ID</dt>
            <dd className="font-mono text-xs break-all">{printer.id}</dd>
            <dt className="text-zinc-500">{t("advanced.driver")}</dt>
            <dd>{printer.driver}</dd>
            <dt className="text-zinc-500">{t("advanced.model")}</dt>
            <dd>{printer.model}</dd>
            <dt className="text-zinc-500">Node</dt>
            <dd className="font-mono text-xs">{printer.nodeId ?? "–"}</dd>
          </dl>
        </div>
        <ErrorText error={save.error} />
        <div className="flex justify-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>
            {t("common.save")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** "Als Systemdrucker freigeben" (spec 9.8): switch, slug, access mode, default scaling, then OS instructions. */
export function SystemPrinterDialog({ printer, onClose }: { printer: Printer; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const ipp = printer.ipp;
  const [enabled, setEnabled] = useState(ipp.enabled);
  const [slug, setSlug] = useState(ipp.slug);
  const [access, setAccess] = useState(ipp.access);
  const [policy, setPolicy] = useState(ipp.defaultPolicy === "hold" ? "fit" : ipp.defaultPolicy);
  const save = useMutation({
    mutationFn: () =>
      api<Printer>("PATCH", `/printers/${printer.id}`, {
        ippEnabled: enabled,
        ippSlug: slug.trim(),
        ippAccess: access,
        ippDefaultPolicy: policy,
      }),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: ["printers"] });
      if (!p.ipp.enabled) onClose();
      else toast({ title: t("ipp.saved"), tone: "ok" });
    },
  });
  // instructions use the saved state
  const saved = save.data?.ipp ?? ipp;
  const uri = saved.uri;
  const tls = uri?.startsWith("ipps://") ?? false;
  const http = uri ? uri.replace(/^ipps:/, "https:").replace(/^ipp:/, "http:") : null;
  const hostPort = uri ? uri.replace(/^ipps?:\/\//, "").replace(/\/ipp\/print\/.*$/, "") : "";
  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(() => toast({ title: t("ipp.copied"), tone: "ok" }));
  const Code = ({ text }: { text: string }) => (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 rounded bg-zinc-100 px-2 py-1 font-mono text-xs break-all dark:bg-zinc-800">{text}</code>
      <Button onClick={() => copy(text)}>{t("ipp.copy")}</Button>
    </div>
  );

  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={`${t("ipp.title")} – ${printer.name}`}>
      <div className="max-h-[70vh] space-y-3 overflow-y-auto pr-1">
        <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("ipp.intro")}</p>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          {t("ipp.enable")}
        </label>
        <Field label={t("ipp.slug")} hint={t("ipp.slugHint")}>
          <Input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} />
        </Field>
        <Field label={t("ipp.access")}>
          <Select value={access} onChange={(e) => setAccess(e.target.value as Printer["ipp"]["access"])}>
            {(["lan", "basic", "open"] as const).map((a) => (
              <option key={a} value={a}>
                {t(`ipp.accessMode.${a}`)}
              </option>
            ))}
          </Select>
        </Field>
        {access === "basic" && !tls && <p className="text-xs text-amber-700 dark:text-amber-300">⚠ {t("ipp.basicNoTls")}</p>}
        {access === "open" && <p className="text-xs text-amber-700 dark:text-amber-300">⚠ {t("ipp.openWarning")}</p>}
        <Field label={t("ipp.scaling")} hint={t("ipp.scalingHint")}>
          <Select value={policy} onChange={(e) => setPolicy(e.target.value)}>
            {(["fit", "fill", "ignore"] as const).map((p) => (
              <option key={p} value={p}>
                {t(`advanced.policy.${p}`)}
              </option>
            ))}
          </Select>
        </Field>
        <ErrorText error={save.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t("common.close")}</Button>
          <Button variant="primary" disabled={save.isPending || !slug.trim()} onClick={() => save.mutate()}>
            {t("common.save")}
          </Button>
        </div>
        {saved.enabled && uri && http && (
          <div className="space-y-3 border-t border-zinc-200 pt-3 text-sm dark:border-zinc-800" data-testid="ipp-instructions">
            <h3 className="font-semibold">{t("ipp.howto")}</h3>
            <Code text={uri} />
            <details open>
              <summary className="cursor-pointer font-medium">Windows 10/11</summary>
              <p className="mt-1">{t("ipp.windows")}</p>
              <Code text={http} />
            </details>
            <details>
              <summary className="cursor-pointer font-medium">macOS</summary>
              <p className="mt-1">{t("ipp.macos")}</p>
              <Code text={hostPort} />
              <Code text={`ipp/print/${saved.slug}`} />
            </details>
            <details>
              <summary className="cursor-pointer font-medium">Linux</summary>
              <p className="mt-1">{t("ipp.linux")}</p>
              <Code text={`lpadmin -p ${saved.slug} -E -v ${uri} -m everywhere`} />
            </details>
            <details>
              <summary className="cursor-pointer font-medium">iOS / Android</summary>
              <p className="mt-1">{t("ipp.mobile")}</p>
            </details>
          </div>
        )}
      </div>
    </Modal>
  );
}
