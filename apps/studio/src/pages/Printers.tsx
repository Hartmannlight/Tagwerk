// Drucker (spec 10.1/10.6): list incl. discovered devices, adopt, add network printer, roll change, settings, calibration, advanced, actions.
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plus, Zap } from "lucide-react";
import {
  api,
  get,
  post,
  type Me,
  type NodeInfo,
  type Page,
  type Printer,
  type SettingProp,
} from "../lib/api.ts";
import { onHubEvent } from "../lib/events.ts";
import { toast } from "../lib/toast.ts";
import { Badge, Button, ErrorText, Field, Input, Modal, Select } from "../components/ui.tsx";
import { RollDialog } from "../components/Dialogs.tsx";
import { AdvancedDialog, CalibrationDialog, SystemPrinterDialog } from "../components/PrinterDialogs.tsx";

export function PrintersPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const me = qc.getQueryData<Me>(["me"]);
  const isAdmin = me?.permissions.includes("printers:manage") ?? false;
  const printers = useQuery({
    queryKey: ["printers", "all", isAdmin],
    queryFn: () => get<Page<Printer>>(isAdmin ? "/printers?all=true" : "/printers"),
  });
  const [roll, setRoll] = useState<Printer | null>(null);
  const [settings, setSettings] = useState<Printer | null>(null);
  const [adding, setAdding] = useState(false);
  const [calib, setCalib] = useState<Printer | null>(null);
  const [advanced, setAdvanced] = useState<Printer | null>(null);
  const [share, setShare] = useState<Printer | null>(null);
  const act = useMutation({
    mutationFn: ({
      p,
      action,
    }: {
      p: Printer;
      action: "adopt" | "pause" | "resume" | "default" | "delete";
    }) =>
      action === "default"
        ? api("PATCH", `/printers/${p.id}`, { isDefault: true })
        : action === "delete"
          ? api("DELETE", `/printers/${p.id}`)
          : post(`/printers/${p.id}/${action}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["printers"] }),
  });
  const device = useMutation({
    mutationFn: ({ p, action }: { p: Printer; action: string }) =>
      post<{ ok: boolean; message?: string }>(`/printers/${p.id}/actions/${action}`, {}),
    onSuccess: (r, v) =>
      toast({
        title: `${v.p.name}: ${v.p.actions.find((a) => a.id === v.action)?.label ?? v.action}`,
        body: r.message ?? (r.ok ? "OK" : t("common.error")),
        tone: r.ok ? "ok" : "error",
      }),
    onError: (e: Error) => toast({ title: t("common.error"), body: e.message, tone: "error" }),
  });
  const items = printers.data?.items ?? [];
  const nodes = useQuery({
    queryKey: ["nodes"],
    queryFn: () => get<Page<NodeInfo>>("/nodes"),
    enabled: isAdmin,
  });
  const nodeName = (id: string | null | undefined) => {
    const n = nodes.data?.items.find((x) => x.id === id);
    return n ? (n.kind === "local" ? t("nodes.local") : n.name) : null;
  };

  return (
    <div className="mx-auto max-w-5xl p-3 md:p-6">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold">{t("printers.title")}</h1>
        {isAdmin && (
          <Button onClick={() => setAdding(true)}>
            <Plus size={16} /> {t("printers.addNetwork")}
          </Button>
        )}
      </div>
      {items.length === 0 && !printers.isLoading && (
        <p className="text-sm text-zinc-500">{t("printers.empty")}</p>
      )}
      <ErrorText error={printers.error ?? act.error} />
      <div className="grid gap-3 md:grid-cols-2">
        {items.map((p) => {
          const st = p.online ? (p.paused ? "paused" : p.status.state) : "offline";
          const address = p.connection ? connectionLabel(p.connection) : null;
          return (
            <div
              key={p.id}
              className={`space-y-2 rounded-lg bg-white p-4 shadow-sm dark:bg-zinc-900 ${p.adopted ? "" : "border border-dashed border-blue-400"}`}
              data-testid="printer-card"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium">
                    {p.name}{" "}
                    {p.isDefault && (
                      <span className="text-xs text-blue-600">· {t("printers.isDefault")}</span>
                    )}
                    {!p.adopted && (
                      <span className="text-xs text-blue-600"> · {t("printers.discovered")}</span>
                    )}
                  </div>
                  <div className="truncate text-xs text-zinc-500">
                    {[p.driver, p.model, `${p.capabilities.dpi} dpi`, address, nodeName(p.nodeId)]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
                <Badge state={st}>{t(`printerState.${st}`, { defaultValue: st })}</Badge>
              </div>
              {p.nodeConflict && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  ⚠ {t("printers.conflict", { node: nodeName(p.nodeConflict) ?? p.nodeConflict })}
                </p>
              )}
              {p.status.conditions.length > 0 && (
                <ul className="text-xs">
                  {p.status.conditions.map((c, i) => (
                    <li
                      key={i}
                      className={
                        c.severity === "error"
                          ? "text-red-600 dark:text-red-400"
                          : "text-amber-700 dark:text-amber-300"
                      }
                    >
                      ⚠ {t(`condition.${c.code}`, { defaultValue: c.message ?? c.code })}
                    </li>
                  ))}
                </ul>
              )}
              {p.adopted && (
                <div className="text-sm">
                  {p.loadedRoll ? (
                    <span
                      className={
                        p.loadedRoll.remainingQuantity <= p.loadedRoll.warnThreshold
                          ? "text-amber-700 dark:text-amber-300"
                          : ""
                      }
                    >
                      {p.loadedRoll.profile.name} –{" "}
                      {t("printers.remaining", { n: Math.round(p.loadedRoll.remainingQuantity) })}
                    </span>
                  ) : (
                    t("quick.noRoll")
                  )}
                </div>
              )}
              <div className="flex flex-wrap gap-1.5">
                {!p.adopted && isAdmin && (
                  <Button variant="primary" onClick={() => act.mutate({ p, action: "adopt" })}>
                    {t("printers.adopt")}
                  </Button>
                )}
                {p.adopted && <Button onClick={() => setRoll(p)}>{t("printers.rollDialog")}</Button>}
                {p.adopted && isAdmin && !p.isDefault && (
                  <Button onClick={() => act.mutate({ p, action: "default" })}>
                    {t("printers.setDefault")}
                  </Button>
                )}
                {p.adopted && isAdmin && (
                  <Button onClick={() => act.mutate({ p, action: p.paused ? "resume" : "pause" })}>
                    {p.paused ? t("printers.resume") : t("printers.pause")}
                  </Button>
                )}
                {p.adopted && isAdmin && Object.keys(p.settingsSchema.properties ?? {}).length > 0 && (
                  <Button onClick={() => setSettings(p)}>{t("printers.settings")}</Button>
                )}
                {p.adopted && isAdmin && (
                  <Button onClick={() => setCalib(p)}>{t("calibration.button")}</Button>
                )}
                {p.adopted && isAdmin && (
                  <Button onClick={() => setAdvanced(p)}>{t("advanced.button")}</Button>
                )}
                {p.adopted && isAdmin && (
                  <Button onClick={() => setShare(p)}>
                    {t("ipp.button")}
                    {p.ipp.enabled ? " ✓" : ""}
                  </Button>
                )}
                {p.adopted && isAdmin && p.driver !== "virtual" && (
                  <Button
                    variant="danger"
                    onClick={() => {
                      if (confirm(t("printers.confirmDelete", { name: p.name })))
                        act.mutate({ p, action: "delete" });
                    }}
                  >
                    {t("printers.delete")}
                  </Button>
                )}
              </div>
              {p.adopted && isAdmin && p.online && p.actions.length > 0 && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">
                    {t("printers.actions")}
                  </summary>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {p.actions.map((a) => (
                      <Button
                        key={a.id}
                        variant={a.dangerous ? "danger" : "default"}
                        title={a.description}
                        disabled={device.isPending}
                        onClick={() => {
                          if (a.dangerous && !confirm(`${a.label}: ${a.description ?? ""}`)) return;
                          device.mutate({ p, action: a.id });
                        }}
                      >
                        <Zap size={14} /> {a.label}
                      </Button>
                    ))}
                  </div>
                </details>
              )}
            </div>
          );
        })}
      </div>
      {roll && <RollDialog printer={roll} open onOpenChange={(v) => !v && setRoll(null)} />}
      {settings && <SettingsDialog printer={settings} onClose={() => setSettings(null)} />}
      {adding && <AddPrinterDialog onClose={() => setAdding(false)} />}
      {calib && <CalibrationDialog printer={calib} onClose={() => setCalib(null)} />}
      {advanced && <AdvancedDialog printer={advanced} onClose={() => setAdvanced(null)} />}
      {share && <SystemPrinterDialog printer={share} onClose={() => setShare(null)} />}
    </div>
  );
}

function connectionLabel(c: Record<string, unknown>): string {
  switch (c.kind) {
    case "tcp":
      return `${c.host}:${c.port}`;
    case "usb":
      return `USB${c.serial ? ` ${c.serial}` : ""}`;
    case "chardev":
    case "serial":
      return String(c.path);
    case "ble":
      return `BLE ${c.address}`;
    default:
      return "";
  }
}

/** Manual network printer at a node (PRN-01, spec 6.2 POST /printers). */
function AddPrinterDialog({ onClose }: { onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const nodes = useQuery({ queryKey: ["nodes"], queryFn: () => get<Page<NodeInfo>>("/nodes") });
  const [name, setName] = useState("Zebra");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("9100");
  const [nodeId, setNodeId] = useState("nod_local");
  const add = useMutation({
    mutationFn: () =>
      post<Printer>("/printers", {
        nodeId,
        driver: "zebra-zpl",
        connection: { kind: "tcp", host: host.trim(), port: Number(port) },
        name: name.trim(),
      }),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: ["printers"] });
      toast({ title: t("printers.added"), body: p.name, tone: "ok" });
      onClose();
    },
  });
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={t("printers.addNetwork")}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <Field label={t("printers.name")}>
          <Input required value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <div className="col-span-2">
            <Field label={t("printers.host")}>
              <Input
                required
                placeholder="192.168.1.50"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
            </Field>
          </div>
          <Field label={t("printers.port")}>
            <Input
              required
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(e.target.value)}
            />
          </Field>
        </div>
        <Field label={t("printers.node")} hint={t("printers.nodeHint")}>
          <Select value={nodeId} onChange={(e) => setNodeId(e.target.value)}>
            {(nodes.data?.items ?? [{ id: "nod_local", name: "Hub", online: true }]).map((n) => (
              <option key={n.id} value={n.id}>
                {n.id === "nod_local" ? t("printers.localNode") : n.name}{" "}
                {n.online ? "" : `(${t("printerState.offline")})`}
              </option>
            ))}
          </Select>
        </Field>
        <p className="text-xs text-zinc-500">{t("printers.driverHint")}</p>
        <ErrorText error={add.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={add.isPending}>
            {t("printers.add")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Form generated purely from the driver's settings schema (spec 8.4): groups, enum labels, advanced, read-only, job scope. */
function SettingsDialog({ printer, onClose }: { printer: Printer; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const current = useQuery({
    queryKey: ["printer-settings", printer.id],
    queryFn: () =>
      get<{
        values: Record<string, unknown>;
        jobSettings: Record<string, unknown>;
        observedAt: string | null;
      }>(`/printers/${printer.id}/settings`),
  });
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [persist, setPersist] = useState(false);
  const props = Object.entries(printer.settingsSchema.properties ?? {}) as [string, SettingProp][];
  const merged: Record<string, unknown> = {
    ...(current.data?.values ?? {}),
    ...(current.data?.jobSettings ?? {}),
    ...values,
  };
  const groups = useMemo(() => {
    const m = new Map<string, { basic: [string, SettingProp][]; advanced: [string, SettingProp][] }>();
    for (const e of props) {
      const g = e[1]["x-group"] ?? t("printers.general");
      if (!m.has(g)) m.set(g, { basic: [], advanced: [] });
      m.get(g)![e[1]["x-advanced"] ? "advanced" : "basic"].push(e);
    }
    return [...m.entries()];
  }, [props, t]);
  const anyPersistable = props.some(([k, s]) => s["x-persistable"] && k in values);

  useEffect(
    () =>
      onHubEvent((type, payload) => {
        if (type === "printer.settings_result" && payload.printerId === printer.id) {
          const failed = payload.state === "failed" || !!payload.error;
          toast({
            title: `${t("printers.settings")}: ${printer.name}`,
            body: payload.error
              ? String(payload.error)
              : t(`printers.applyState.${String(payload.state)}`, { defaultValue: String(payload.state) }),
            tone: failed ? "error" : payload.state === "applied" ? "ok" : "warn",
          });
          void qc.invalidateQueries({ queryKey: ["printer-settings", printer.id] });
        }
      }),
    [printer.id, printer.name, qc, t],
  );
  const read = useMutation({
    mutationFn: () => post(`/printers/${printer.id}/settings/read`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["printer-settings", printer.id] }),
  });
  const save = useMutation({
    mutationFn: () => api<{ state: string }>("PUT", `/printers/${printer.id}/settings`, { values, persist }),
    onSuccess: (r) => {
      if (r.state === "pending") toast({ title: t("printers.settingsSent"), tone: "info" });
      void qc.invalidateQueries({ queryKey: ["printer-settings", printer.id] });
      onClose();
    },
  });

  const control = (key: string, s: SettingProp) => {
    const v = merged[key] ?? s.default;
    const disabled = !!s["x-readonly"];
    const set = (x: unknown) => setValues({ ...values, [key]: x });
    if (s.enum) {
      return (
        <Select
          disabled={disabled}
          value={v === undefined ? "" : String(v)}
          onChange={(e) => set(typeof s.enum![0] === "number" ? Number(e.target.value) : e.target.value)}
        >
          {v === undefined && <option value="">–</option>}
          {s.enum.map((o, i) => (
            <option key={String(o)} value={String(o)}>
              {s["x-enumLabels"]?.[i] ?? String(o)}
            </option>
          ))}
        </Select>
      );
    }
    if (s.type === "boolean")
      return (
        <input
          type="checkbox"
          disabled={disabled}
          checked={Boolean(v)}
          onChange={(e) => set(e.target.checked)}
        />
      );
    if (s.type === "integer" || s.type === "number") {
      return (
        <div className="flex items-center gap-2">
          <Input
            type="number"
            disabled={disabled}
            min={s.minimum}
            max={s.maximum}
            step={s.type === "integer" ? 1 : "any"}
            value={v === undefined ? "" : String(v)}
            onChange={(e) => set(e.target.value === "" ? undefined : Number(e.target.value))}
          />
          {s["x-unit"] && <span className="text-xs text-zinc-500">{s["x-unit"]}</span>}
        </div>
      );
    }
    return (
      <Input
        disabled={disabled}
        value={v === undefined ? "" : String(v)}
        onChange={(e) => set(e.target.value)}
      />
    );
  };
  const row = ([key, s]: [string, SettingProp]) => (
    <label key={key} className="block space-y-1 text-sm">
      <span className="font-medium">
        {s.title ?? key}
        {key in values && <span className="text-blue-600"> •</span>}
        {s["x-scope"] === "job" && (
          <span className="ml-1 text-xs font-normal text-zinc-500">({t("printers.perJob")})</span>
        )}
      </span>
      {control(key, s)}
      {s.description && <span className="block text-xs text-zinc-500">{s.description}</span>}
    </label>
  );

  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={`${t("printers.settings")} – ${printer.name}`}>
      <div className="mb-2 flex items-center justify-between text-xs text-zinc-500">
        <span>
          {current.data?.observedAt
            ? t("printers.readAt", { at: new Date(current.data.observedAt).toLocaleString() })
            : t("printers.neverRead")}
        </span>
        <Button variant="ghost" disabled={read.isPending || !printer.online} onClick={() => read.mutate()}>
          {t("printers.readNow")}
        </Button>
      </div>
      <ErrorText error={read.error} />
      <div className="max-h-[55vh] space-y-4 overflow-auto pr-1">
        {groups.map(([g, { basic, advanced }]) => (
          <fieldset key={g} className="space-y-3">
            <legend className="mb-1 text-xs font-semibold tracking-wide text-zinc-500 uppercase">{g}</legend>
            {basic.map(row)}
            {advanced.length > 0 && (
              <details>
                <summary className="cursor-pointer text-xs text-zinc-500">{t("printers.advanced")}</summary>
                <div className="mt-2 space-y-3">{advanced.map(row)}</div>
              </details>
            )}
          </fieldset>
        ))}
      </div>
      {anyPersistable && (
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={persist}
            onChange={(e) => setPersist(e.target.checked)}
            className="mt-1"
          />
          <span>
            {t("printers.persist")}
            <span className="block text-xs text-zinc-500">{t("printers.persistHint")}</span>
          </span>
        </label>
      )}
      <ErrorText error={save.error} />
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          disabled={Object.keys(values).length === 0 || save.isPending}
          onClick={() => save.mutate()}
        >
          {t("printers.apply")}
        </Button>
      </div>
    </Modal>
  );
}
