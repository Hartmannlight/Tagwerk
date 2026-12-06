// Nodes (NOD-01/02, spec 7.2, 10.6 "Node koppeln"): list with status, pairing dialog with the command to copy,
// rename, lock and remove.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Copy, Plus } from "lucide-react";
import { api, get, post, type NodeInfo, type Page } from "../lib/api.ts";
import { onHubEvent } from "../lib/events.ts";
import { toast } from "../lib/toast.ts";
import { Badge, Button, ErrorText, Input, Modal } from "../components/ui.tsx";

type NodesPage = Page<NodeInfo> & { hubVersion?: string };

export function NodesPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const nodes = useQuery({ queryKey: ["nodes"], queryFn: () => get<NodesPage>("/nodes") });
  const [pairing, setPairing] = useState(false);
  const [renaming, setRenaming] = useState<NodeInfo | null>(null);
  const act = useMutation({
    mutationFn: ({ n, action }: { n: NodeInfo; action: "lock" | "unlock" | "delete" }) =>
      action === "delete"
        ? api("DELETE", `/nodes/${n.id}`)
        : api("PATCH", `/nodes/${n.id}`, { disabled: action === "lock" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      void qc.invalidateQueries({ queryKey: ["printers"] });
    },
  });
  const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(i18n.language) : "–");
  const items = nodes.data?.items ?? [];

  return (
    <div className="mx-auto max-w-5xl p-3 md:p-6">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold">{t("nodes.title")}</h1>
        <Button onClick={() => setPairing(true)}>
          <Plus size={16} /> {t("nodes.add")}
        </Button>
      </div>
      <ErrorText error={nodes.error ?? act.error} />
      <div className="grid gap-3 md:grid-cols-2">
        {items.map((n) => {
          const state = n.disabledAt ? "offline" : n.online ? "ready" : "offline";
          const outdated = !!(
            n.version &&
            nodes.data?.hubVersion &&
            n.version !== nodes.data.hubVersion &&
            n.kind === "remote"
          );
          return (
            <div
              key={n.id}
              data-testid="node-card"
              className="space-y-2 rounded-lg bg-white p-4 shadow-sm dark:bg-zinc-900"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium">{n.kind === "local" ? t("nodes.local") : n.name}</div>
                  <div className="truncate text-xs text-zinc-500">
                    {[n.platform, n.version && `v${n.version}`, n.lastIp].filter(Boolean).join(" · ")}
                  </div>
                </div>
                <Badge state={n.disabledAt ? "failed" : state}>
                  {n.disabledAt ? t("nodes.locked") : n.online ? t("nodes.online") : t("nodes.offline")}
                </Badge>
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-sm">
                <dt className="text-zinc-500">{t("nodes.lastSeen")}</dt>
                <dd>{n.online ? t("nodes.now") : fmt(n.lastSeenAt)}</dd>
                <dt className="text-zinc-500">{t("nodes.printers")}</dt>
                <dd>{n.printers ?? 0}</dd>
              </dl>
              {outdated && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  ⚠ {t("nodes.outdated", { hub: nodes.data?.hubVersion })}
                </p>
              )}
              {n.kind === "remote" && (
                <div className="flex flex-wrap gap-1.5">
                  <Button onClick={() => setRenaming(n)}>{t("nodes.rename")}</Button>
                  <Button onClick={() => act.mutate({ n, action: n.disabledAt ? "unlock" : "lock" })}>
                    {n.disabledAt ? t("nodes.unlock") : t("nodes.lock")}
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() => {
                      if (confirm(t("nodes.confirmDelete", { name: n.name })))
                        act.mutate({ n, action: "delete" });
                    }}
                  >
                    {t("nodes.delete")}
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {pairing && <PairDialog onClose={() => setPairing(false)} />}
      {renaming && <RenameDialog node={renaming} onClose={() => setRenaming(null)} />}
    </div>
  );
}

function PairDialog({ onClose }: { onClose(): void }) {
  const { t } = useTranslation();
  const token = useQuery({
    queryKey: ["pairing-token"],
    queryFn: () =>
      post<{ token: string; expiresAt: string; command: string; fingerprint: string | null }>(
        "/nodes/pairing-tokens",
        {},
      ),
    staleTime: Infinity,
    gcTime: 0,
  });
  const [paired, setPaired] = useState<string | null>(null);
  useEffect(
    () =>
      onHubEvent((type) => {
        if (type === "node.connected") setPaired(t("nodes.pairedLive"));
      }),
    [t],
  );
  const copy = async () => {
    if (!token.data) return;
    try {
      await navigator.clipboard.writeText(token.data.command);
      toast({ title: t("nodes.copied"), tone: "ok" });
    } catch {
      // clipboard needs a secure context: select the text instead
      document.getElementById("pair-command")?.focus();
    }
  };
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={t("nodes.add")}>
      <div className="space-y-3 text-sm">
        <ol className="list-decimal space-y-1 pl-5 text-zinc-600 dark:text-zinc-400">
          <li>{t("nodes.step1")}</li>
          <li>{t("nodes.step2")}</li>
          <li>{t("nodes.step3")}</li>
        </ol>
        {token.data && (
          <>
            <textarea
              id="pair-command"
              readOnly
              aria-label={t("nodes.command")}
              value={token.data.command}
              onFocus={(e) => e.currentTarget.select()}
              className="h-24 w-full resize-none rounded-md border border-zinc-300 bg-zinc-50 p-2 font-mono text-xs break-all dark:border-zinc-700 dark:bg-zinc-950"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-zinc-500">
                {t("nodes.expires", { time: new Date(token.data.expiresAt).toLocaleTimeString() })}
              </span>
              <Button onClick={() => void copy()}>
                <Copy size={14} /> {t("nodes.copy")}
              </Button>
            </div>
          </>
        )}
        <ErrorText error={token.error} />
        {paired && <p className="font-medium text-green-700 dark:text-green-400">✓ {paired}</p>}
        <div className="flex justify-end">
          <Button onClick={onClose}>{t("common.close")}</Button>
        </div>
      </div>
    </Modal>
  );
}

function RenameDialog({ node, onClose }: { node: NodeInfo; onClose(): void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [name, setName] = useState(node.name);
  const save = useMutation({
    mutationFn: () => api("PATCH", `/nodes/${node.id}`, { name: name.trim() }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      onClose();
    },
  });
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={t("nodes.rename")}>
      <div className="space-y-3">
        <Input value={name} onChange={(e) => setName(e.target.value)} aria-label={t("nodes.name")} />
        <ErrorText error={save.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>
            {t("common.save")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
