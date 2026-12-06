// One SSE connection per tab (spec 10.1): invalidates TanStack-Query caches and fans events out to listeners.
import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Job } from "./api.ts";

type Listener = (type: string, payload: Record<string, unknown>) => void;
const listeners = new Set<Listener>();

export function onHubEvent(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const TYPES = [
  "job.created",
  "job.updated",
  "job.progress",
  "printer.updated",
  "printer.moved",
  "printer.settings_result",
  "media.low",
  "media.empty",
  "node.connected",
  "node.disconnected",
];

export function useHubEvents(qc: QueryClient, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const es = new EventSource(`/api/v1/events?types=${encodeURIComponent(TYPES.join(","))}`);
    const handle = (type: string) => (ev: MessageEvent) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (type.startsWith("job.")) {
        if (type !== "job.progress") {
          const job = payload as unknown as Job;
          qc.setQueryData(["job", job.id], (old: unknown) => (old ? { ...(old as object), ...job } : old));
          void qc.invalidateQueries({ queryKey: ["jobs"] });
          // finished jobs change the roll stock and the hardware counter
          if (["completed", "failed", "unknown", "canceled"].includes(job.state))
            void qc.invalidateQueries({ queryKey: ["printers"] });
        } else {
          qc.setQueryData(["job", payload.id], (old: unknown) =>
            old ? { ...(old as object), labelsDone: payload.labelsDone } : old,
          );
        }
      }
      if (type.startsWith("printer.") || type.startsWith("media.") || type.startsWith("node.")) {
        void qc.invalidateQueries({ queryKey: ["printers"] });
        if (type.startsWith("node.") || type === "printer.moved")
          void qc.invalidateQueries({ queryKey: ["nodes"] });
        if (typeof payload.id === "string") void qc.invalidateQueries({ queryKey: ["printer", payload.id] });
      }
      for (const l of listeners) l(type, payload);
    };
    for (const t of TYPES) es.addEventListener(t, handle(t) as EventListener);
    return () => es.close();
  }, [qc, enabled]);
}
