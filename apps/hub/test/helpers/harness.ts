import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { loadConfig, type Config } from "../../src/config.ts";
import { createHub, type Hub } from "../../src/hub.ts";
import { buildApp } from "../../src/http/app.ts";
import { FakeNode } from "./fake-node.ts";

export const ADMIN = { username: "admin", password: "Werkbank-2026!x" };

export class Client {
  base: string;
  cookie = "";
  bearer = "";
  constructor(base: string) {
    this.base = base;
  }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers };
    if (body !== undefined) h["content-type"] = "application/json";
    if (this.cookie) {
      h.cookie = this.cookie;
      if (method !== "GET" && method !== "HEAD") h["x-tagwerk-csrf"] ??= "1";
    }
    if (this.bearer) h.authorization = `Bearer ${this.bearer}`;
    const res = await fetch(this.base + path, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const [kv] = c.split(";");
      if (kv!.startsWith("tw_session=")) this.cookie = kv!.endsWith("=") ? "" : kv!;
    }
    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("json")
      ? await res.json()
      : ct.startsWith("image/")
        ? new Uint8Array(await res.arrayBuffer())
        : await res.text();
    return { status: res.status, data: data as any, headers: res.headers };
  }
  get(p: string) {
    return this.req("GET", p);
  }
  post(p: string, b?: unknown, h?: Record<string, string>) {
    return this.req("POST", p, b ?? {}, h);
  }
  put(p: string, b?: unknown) {
    return this.req("PUT", p, b ?? {});
  }
  patch(p: string, b?: unknown) {
    return this.req("PATCH", p, b ?? {});
  }
}

export interface TestHub {
  hub: Hub;
  app: FastifyInstance;
  base: string;
  wsUrl: string;
  admin: Client;
  client(): Client;
  node(): FakeNode;
  close(): Promise<void>;
}

export async function startTestHub(
  overrides: Partial<Config> = {},
  opts: { setup?: boolean } = {},
): Promise<TestHub> {
  const dir = mkdtempSync(join(tmpdir(), "tagwerk-hub-test-"));
  const config = loadConfig(
    {},
    {
      dataDir: dir,
      httpPort: 0,
      logLevel: "silent",
      localNode: false,
      renderWorkers: 1,
      unknownTimeoutSec: 2,
      ...overrides,
    },
  );
  const hub = await createHub(config);
  const app = await buildApp(hub);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as { port: number };
  hub.httpPort = addr.port;
  const base = `${hub.tls ? "https" : "http"}://127.0.0.1:${addr.port}/api/v1`;
  const wsUrl = `${hub.tls ? "wss" : "ws"}://127.0.0.1:${addr.port}/node`;
  const admin = new Client(base);
  if (opts.setup !== false) {
    const r = await admin.post("/setup", { ...ADMIN, displayName: "Admin" });
    if (r.status !== 201) throw new Error(`setup failed ${r.status} ${JSON.stringify(r.data)}`);
  }
  const nodes: FakeNode[] = [];
  return {
    hub,
    app,
    base,
    wsUrl,
    admin,
    client: () => new Client(base),
    node: () => {
      const n = new FakeNode(wsUrl, hub.localNodeToken);
      nodes.push(n);
      return n;
    },
    async close() {
      for (const n of nodes) n.close();
      await app.close();
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function waitFor<T>(
  fn: () => Promise<T> | T,
  pred: (v: T) => boolean,
  timeoutMs = 8000,
  stepMs = 25,
): Promise<T> {
  const t0 = Date.now();
  let last: T;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() - t0 > timeoutMs)
      throw new Error(`waitFor timeout; last=${JSON.stringify(last)?.slice(0, 500)}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export async function jobState(c: Client, id: string, states: string[], timeoutMs?: number) {
  return waitFor(
    async () => (await c.get(`/jobs/${id}`)).data,
    (j: any) => states.includes(j.state),
    timeoutMs,
  );
}
