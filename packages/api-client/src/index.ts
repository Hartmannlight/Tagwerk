// Typed client for the Tagwerk hub (spec 6). Every path, body and query of the API is typed from the OpenAPI document
// (src/schema.d.ts, regenerated with `pnpm --filter @tagwerk/api-client run generate`).
//
//   import { createTagwerkClient } from "@tagwerk/api-client";
//   const tw = createTagwerkClient({ baseUrl: "http://hub:8080", token: process.env.TAGWERK_TOKEN });
//   const job = await tw.print({ template: "inventar", target: "werkstatt", data: { name: "Akkuschrauber", id: "INV-00423" } },
//                              { idempotencyKey: "item-4711-label-1" });
//   const { data } = await tw.api.GET("/templates/{id}/fields", { params: { path: { id: "inventar" } } });
import createClient, { type Client } from "openapi-fetch";
import type { paths } from "./schema.d.ts";

export type { paths, components, operations } from "./schema.d.ts";

export type PrintBody = NonNullable<paths["/print"]["post"]["requestBody"]>["content"]["application/json"];
export type RenderBody = NonNullable<paths["/render"]["post"]["requestBody"]>["content"]["application/json"];

/** RFC 7807 problem details as the hub returns them (spec 6.2). */
export class TagwerkError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.detail ?? body.title ?? `HTTP ${status}`));
    this.status = status;
    this.code = String(body.code ?? "error");
    this.body = body;
  }
}

export interface TagwerkClientOptions {
  /** hub origin, e.g. http://hub:8080 (the /api/v1 prefix is added) */
  baseUrl: string;
  /** API key `tw_…` (spec 6.1) */
  token?: string;
  fetch?: typeof globalThis.fetch;
}

export interface TagwerkClient {
  /** the raw typed client: `api.GET("/jobs/{id}", …)`, `api.POST("/print", …)`, … */
  api: Client<paths>;
  /** POST /print; an idempotency key makes retries safe (same key + same body → same job, spec 6.2) */
  print(body: PrintBody, opts?: { idempotencyKey?: string }): Promise<Job>;
  /** GET /jobs/{id} */
  job(id: string): Promise<Job>;
  /** polls a job until it reaches a final state (or `held`) */
  waitForJob(id: string, opts?: { timeoutMs?: number; intervalMs?: number }): Promise<Job>;
  /** POST /render → PNG (one label) or PDF bytes */
  render(body: RenderBody, format?: "png" | "pdf"): Promise<Uint8Array>;
}

/** Job as returned by the hub (compact; see spec 6.3 for all fields). */
export interface Job {
  id: string;
  state: "queued" | "rendering" | "ready" | "dispatched" | "printing" | "completed" | "failed" | "unknown" | "canceled" | "held";
  labelCount: number;
  labelsDone: number;
  holdReason?: string | null;
  [k: string]: unknown;
}

const FINAL = new Set(["completed", "failed", "unknown", "canceled", "held"]);

export function createTagwerkClient(o: TagwerkClientOptions): TagwerkClient {
  const f = o.fetch ?? globalThis.fetch;
  const headers: Record<string, string> = o.token ? { Authorization: `Bearer ${o.token}` } : {};
  const api = createClient<paths>({ baseUrl: `${o.baseUrl.replace(/\/+$/, "")}/api/v1`, headers, fetch: f });
  const fail = (res: Response, error: unknown): never => {
    throw new TagwerkError(res.status, (error ?? {}) as Record<string, unknown>);
  };
  const client: TagwerkClient = {
    api,
    async print(body, opts) {
      const { data, error, response } = await api.POST("/print", {
        body,
        headers: opts?.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {},
      });
      if (!response.ok) fail(response, error);
      return data as unknown as Job;
    },
    async job(id) {
      const { data, error, response } = await api.GET("/jobs/{id}", { params: { path: { id } } });
      if (!response.ok) fail(response, error);
      return data as unknown as Job;
    },
    async waitForJob(id, opts = {}) {
      const until = Date.now() + (opts.timeoutMs ?? 60_000);
      for (;;) {
        const j = await client.job(id);
        if (FINAL.has(j.state)) return j;
        if (Date.now() > until) throw new TagwerkError(408, { code: "timeout", detail: `job ${id} still ${j.state}` });
        await new Promise((r) => setTimeout(r, opts.intervalMs ?? 500));
      }
    },
    async render(body, format = "png") {
      const { error, response } = await api.POST("/render", { body, params: { query: { format } } as never, parseAs: "stream" });
      if (!response.ok) fail(response, error);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
  return client;
}
