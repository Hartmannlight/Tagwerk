// M3: hub with own TLS (self-signed test certificate) ↔ real tagwerk-node with certificate pinning (spec 7.2/7.3).
// Runs only with TAGWERK_NODE_BIN (Linux container). The certificate in fixtures/tls is a throw-away test certificate.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";

const BIN = process.env.TAGWERK_NODE_BIN;
const run = BIN && existsSync(BIN) ? describe : describe.skip;
const FIX = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tls");
const exec = promisify(execFile);

// the test client talks to the self-signed hub; the node under test verifies by pinning
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

run("hub TLS ↔ tagwerk-node pinning (M3)", () => {
  let t: TestHub;
  let origin: string;
  const dirs: string[] = [];
  const procs: ChildProcess[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "tagwerk-node-"));
    dirs.push(d);
    return d;
  };
  const nodeCmd = (args: string[]) =>
    exec(BIN!, ["--config", "/nonexistent/node.toml", ...args], { timeout: 20_000 }).then(
      (r) => ({ code: 0, out: r.stdout + r.stderr }),
      (e: { code?: number; stdout?: string; stderr?: string }) => ({
        code: e.code ?? 1,
        out: (e.stdout ?? "") + (e.stderr ?? ""),
      }),
    );

  beforeAll(async () => {
    t = await startTestHub({
      localNode: true,
      localNodeBin: BIN,
      tlsCert: join(FIX, "test-cert.pem"),
      tlsKey: join(FIX, "test-key.pem"),
    });
    origin = new URL(t.base).origin;
    t.hub.startBackground(Number(new URL(t.base).port));
  }, 30_000);

  afterAll(async () => {
    for (const p of procs) p.kill("SIGTERM");
    await t?.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("M3 the hub serves HTTPS and the sidecar connects via wss with the pinned own certificate", async () => {
    expect(t.base.startsWith("https://")).toBe(true);
    expect(t.hub.tls?.selfSigned).toBe(true);
    const items = await waitFor(
      async () => (await t.admin.get("/printers")).data.items,
      (xs: any[]) => xs.some((x) => x.driver === "virtual" && x.online),
      20_000,
    );
    expect(items.find((x: any) => x.driver === "virtual").nodeId).toBe("nod_local");
  });

  it("M3 the pairing command carries the fingerprint of a self-signed hub certificate", async () => {
    const r = await t.admin.post("/nodes/pairing-tokens", {});
    expect(r.status).toBe(201);
    expect(r.data.fingerprint).toBe(t.hub.tls!.fingerprint);
    expect(r.data.command).toContain(`--fingerprint ${t.hub.tls!.fingerprint}`);
    expect(r.data.command).toMatch(/^sudo tagwerk-node pair --hub https:\/\/.+ --token twp_/);
  });

  it("M3 pair refuses a wrong fingerprint, accepts the right one and stores it; run connects with pinning", async () => {
    const wrong = await t.admin.post("/nodes/pairing-tokens", {});
    const d1 = tmp();
    const bad = await nodeCmd([
      "pair",
      "--hub",
      origin,
      "--token",
      wrong.data.token,
      "--fingerprint",
      `sha256:${"00:".repeat(31)}00`,
      "--name",
      "falsch",
      "--data-dir",
      d1,
    ]);
    expect(bad.code).not.toBe(0);
    expect(bad.out).toMatch(/fingerprint/i);
    // the token was not consumed by the failed TLS handshake
    const d2 = tmp();
    const ok = await nodeCmd([
      "pair",
      "--hub",
      origin,
      "--token",
      wrong.data.token,
      "--fingerprint",
      t.hub.tls!.fingerprint,
      "--name",
      "pi-test",
      "--data-dir",
      d2,
    ]);
    expect(ok.code, ok.out).toBe(0);
    const creds = readFileSync(join(d2, "credentials.toml"), "utf8");
    expect(creds).toContain(t.hub.tls!.fingerprint);

    const p = spawn(BIN!, ["--config", "/nonexistent/node.toml", "run", "--data-dir", d2], {
      stdio: "ignore",
    });
    procs.push(p);
    const nodes = await waitFor(
      async () => (await t.admin.get("/nodes")).data.items,
      (xs: any[]) => xs.some((n) => n.name === "pi-test" && n.online),
      20_000,
    );
    const n = nodes.find((x: any) => x.name === "pi-test");
    expect(n.kind).toBe("remote");
    expect(n.platform).toMatch(/^linux\//);
  });
});
