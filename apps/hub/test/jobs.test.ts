import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getQuickFormat, type LabelDocument } from "@tagwerk/label-format";
import { schema } from "../src/db/index.ts";
import type { FakeNode } from "./helpers/fake-node.ts";
import { jobState, startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
let node: FakeNode;
let printerId: string;

const ledger = (jobId: string) =>
  t.hub.db.select().from(schema.ledger).where(eq(schema.ledger.jobId, jobId)).all();
const print = (body: Record<string, unknown>, headers?: Record<string, string>) =>
  t.admin.post("/print", { template: "qf-text", data: { text: "Hallo Welt" }, ...body }, headers);

beforeAll(async () => {
  t = await startTestHub();
  node = t.node();
  await node.connect();
  printerId = await node.attachedPrinter();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  node.behavior = "ok";
  // make sure the node is connected and the printer is ready
  if (node.ws.readyState !== node.ws.OPEN) await node.connect();
  node.sendStatus("ready");
  await waitFor(
    async () => (await t.admin.get(`/printers/${printerId}`)).data,
    (p: any) => p.online && p.status.state === "ready",
  );
});

describe("M1 print flow", () => {
  it("PRN-01 the local virtual test printer is adopted automatically, default, with a test roll", async () => {
    const r = await t.admin.get("/printers");
    expect(r.status).toBe(200);
    const p = r.data.items.find((x: any) => x.id === printerId);
    expect(p.driver).toBe("virtual");
    expect(p.adopted).toBe(true);
    expect(p.isDefault).toBe(true);
    expect(p.online).toBe(true);
    expect(p.loadedRoll.profile.widthMm).toBe(50);
  });

  it("JOB-01 JOB-02 CNT-01 MED-03 text print → completed, artifact, ledger row, roll decremented", async () => {
    const before = (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll.remainingQuantity;
    const r = await print({ source: "quick" });
    expect(r.status).toBe(201);
    expect(r.data.state).toMatch(/queued|rendering|ready/);
    expect(r.data.printer.id).toBe(printerId);
    const j = await jobState(t.admin, r.data.id, ["completed"]);
    expect(j.source).toBe("quick");
    expect(j.labelsDone).toBe(1);
    expect(j.attempts).toHaveLength(1);
    expect(j.attempts[0].state).toBe("completed");
    expect(j.labels).toHaveLength(1);
    const png = await t.admin.get(j.labels[0].url.replace("/api/v1", ""));
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toBe("image/png");
    const rows = ledger(j.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: "printed",
      confirmation: "device",
      printerId,
      templateId: "qf-text",
      source: "quick",
    });
    const after = (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll.remainingQuantity;
    expect(after).toBe(before - 1);
    // what the node received is the artifact: 50×25 mm @203 dpi
    const printed = node.printed.find((p) => p.jobId === j.id)!;
    expect(printed.labels).toBe(1);
    expect(printed.pageBytes[0]).toBe(Math.ceil(400 / 8) * 200);
  });

  it("JOB-04 SSE delivers job.created / job.updated up to completed (with Last-Event-ID resume)", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${t.base}/events?types=job`, {
      headers: { cookie: t.admin.cookie },
      signal: ctrl.signal,
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const r = await print({});
    let buf = "";
    const dec = new TextDecoder();
    while (!buf.includes(`"state":"completed"`) || !buf.includes(r.data.id)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
    }
    ctrl.abort();
    expect(buf).toContain("event: job.created");
    expect(buf).toContain("event: job.updated");
    const ids = [...buf.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids.length).toBeGreaterThan(2);
    // resume: everything after the first id is replayed
    const ctrl2 = new AbortController();
    const res2 = await fetch(`${t.base}/events?types=job`, {
      headers: { cookie: t.admin.cookie, "last-event-id": String(ids[0]) },
      signal: ctrl2.signal,
    });
    const reader2 = res2.body!.getReader();
    let buf2 = "";
    while (!buf2.includes(`id: ${ids.at(-1)}`)) {
      const { value, done } = await reader2.read();
      if (done) break;
      buf2 += dec.decode(value);
    }
    ctrl2.abort();
    expect(buf2).toContain(`id: ${ids[1]}`);
    expect(buf2).not.toContain(`id: ${ids[0]}\n`);
  });

  it("CNT-01 copies: one ledger row per label, progress counted", async () => {
    const r = await print({ copies: 3 });
    const j = await jobState(t.admin, r.data.id, ["completed"]);
    expect(j.labelCount).toBe(3);
    expect(ledger(j.id).map((x) => x.labelIndex)).toEqual([0, 1, 2]);
  });

  it("CNT-03 counters are reserved per label inside the job transaction", async () => {
    const doc: LabelDocument = structuredClone(getQuickFormat("qf-text")!.document);
    (doc.pages[0]!.root.children[0] as { content: string }).content = "BOX {{counter.box}}";
    t.hub.counters.create({ name: "box", prefix: "B-", pad: 3 });
    const r = await t.admin.post("/print", { document: doc, copies: 2 });
    expect(r.status).toBe(201);
    await jobState(t.admin, r.data.id, ["completed"]);
    expect(t.hub.counters.get("box")!.value).toBe(2);
    const r2 = await t.admin.post("/print", { document: doc });
    await jobState(t.admin, r2.data.id, ["completed"]);
    expect(t.hub.counters.get("box")!.value).toBe(3);
  });
});

describe("state machine with virtual behaviours", () => {
  it("JOB-06 rejection (printer offline) → back to ready, dispatched again once the printer is ready", async () => {
    node.behavior = "reject_offline";
    const r = await print({});
    await waitFor(
      () => t.hub.jobs.attempts(r.data.id),
      (a) => a.length >= 1 && a[0]!.state === "failed",
    );
    const mid = (await t.admin.get(`/jobs/${r.data.id}`)).data;
    expect(mid.state).toBe("ready");
    node.behavior = "ok";
    node.sendStatus("ready");
    const j = await jobState(t.admin, r.data.id, ["completed"]);
    expect(j.attempts.length).toBe(2);
    expect(ledger(j.id)).toHaveLength(1);
  });

  it("JOB-06 failed before start (safe) → failed, retry → completed with a new attempt and the same artifact", async () => {
    node.behavior = "fail_before_start";
    const r = await print({});
    const f = await jobState(t.admin, r.data.id, ["failed", "completed", "unknown"]);
    expect(f.state).toBe("failed");
    expect(f.errorCode).toBe("device_error");
    expect(ledger(f.id)).toHaveLength(0);
    node.behavior = "ok";
    const rr = await t.admin.post(`/jobs/${f.id}/retry`);
    expect(rr.status).toBe(200);
    const j = await jobState(t.admin, f.id, ["completed"]);
    expect(j.attempts.map((a: any) => a.state)).toEqual(["failed", "completed"]);
    expect(ledger(j.id)).toHaveLength(1);
    // retry only allowed from failed
    expect((await t.admin.post(`/jobs/${f.id}/retry`)).status).toBe(409);
  });

  it("JOB-06 failed midway (safe) → retry prints only the remaining labels", async () => {
    node.behavior = "fail_midway_safe";
    const r = await print({ copies: 4 });
    const f = await jobState(t.admin, r.data.id, ["failed", "completed", "unknown"]);
    expect(f.state).toBe("failed");
    expect(f.labelsDone).toBe(2);
    expect(ledger(f.id)).toHaveLength(2);
    node.behavior = "ok";
    await t.admin.post(`/jobs/${f.id}/retry`);
    const j = await jobState(t.admin, f.id, ["completed"]);
    expect(j.labelsDone).toBe(4);
    expect(ledger(j.id).map((x) => x.labelIndex)).toEqual([0, 1, 2, 3]);
    expect(node.printed.filter((p) => p.jobId === j.id).at(-1)!.labels).toBe(2);
  });

  it("JOB-05 failed midway (unsafe) → unknown; remaining labels are ledgered as unknown; never auto-retried; reprint after confirmation", async () => {
    node.behavior = "fail_midway_unknown";
    const r = await print({ copies: 4 });
    const u = await jobState(t.admin, r.data.id, ["unknown", "failed", "completed"]);
    expect(u.state).toBe("unknown");
    const rows = ledger(u.id);
    expect(rows.filter((x) => x.outcome === "printed")).toHaveLength(2);
    expect(rows.filter((x) => x.outcome === "unknown").map((x) => x.confirmation)).toEqual([
      "estimated",
      "estimated",
    ]);
    // not retried automatically
    await new Promise((res) => setTimeout(res, 300));
    expect((await t.admin.get(`/jobs/${u.id}`)).data.state).toBe("unknown");
    expect((await t.admin.post(`/jobs/${u.id}/retry`)).status).toBe(409);
    // reprint requires confirm
    expect((await t.admin.post(`/jobs/${u.id}/reprint`, {})).status).toBe(400);
    node.behavior = "ok";
    const rp = await t.admin.post(`/jobs/${u.id}/reprint`, { confirm: true, fromLabel: 2 });
    expect(rp.status).toBe(201);
    expect(rp.data.reprintOf).toBe(u.id);
    expect(rp.data.source).toBe("reprint");
    expect(rp.data.labelCount).toBe(2);
    const j = await jobState(t.admin, rp.data.id, ["completed"]);
    expect(ledger(j.id)).toHaveLength(2);
  });

  it("JOB-05 node disconnects mid-print and reports completion after reconnect → completed", async () => {
    node.behavior = "disconnect_midway";
    const r = await print({ copies: 4 });
    await waitFor(
      () => node.inflight.length,
      (n) => n > 0,
    );
    node.behavior = "ok";
    await node.connect();
    const j = await jobState(t.admin, r.data.id, ["completed", "unknown"]);
    expect(j.state).toBe("completed");
    expect(ledger(j.id)).toHaveLength(4);
  });

  it("JOB-05 node restarts during print (inflight marker → unknown) → unknown", async () => {
    node.behavior = "hang";
    const r = await print({ copies: 3 });
    await jobState(t.admin, r.data.id, ["printing"]);
    const att = t.hub.jobs.attempts(r.data.id).at(-1)!;
    node.crash();
    node.running = null;
    node.behavior = "ok";
    node.inflight = [
      { jobId: r.data.id, attemptId: att.id, printerId, state: "unknown", labelsDone: 1, bytesSent: 10 },
    ];
    await node.connect();
    const j = await jobState(t.admin, r.data.id, ["unknown", "completed"]);
    expect(j.state).toBe("unknown");
    const rows = ledger(j.id);
    expect(rows.filter((x) => x.outcome === "printed")).toHaveLength(1);
    expect(rows.filter((x) => x.outcome === "unknown")).toHaveLength(2);
  });

  it("JOB-05 node gone without result for longer than the timeout → unknown", async () => {
    node.behavior = "hang";
    const r = await print({});
    await jobState(t.admin, r.data.id, ["printing"]);
    node.crash();
    node.running = null;
    const j = await jobState(t.admin, r.data.id, ["unknown"], 6000);
    expect(j.errorCode).toBe("node_lost");
    node.behavior = "ok";
    await node.connect();
  });

  it("JOB-04 cancel: held/ready jobs are canceled immediately, printing jobs cannot be canceled", async () => {
    await t.admin.post(`/printers/${printerId}/pause`);
    const r = await print({});
    const ready = await jobState(t.admin, r.data.id, ["ready"]);
    const c = await t.admin.post(`/jobs/${ready.id}/cancel`);
    expect(c.status).toBe(200);
    expect(c.data.state).toBe("canceled");
    await t.admin.post(`/printers/${printerId}/resume`);
    node.behavior = "hang";
    const r2 = await print({});
    await jobState(t.admin, r2.data.id, ["printing"]);
    expect((await t.admin.post(`/jobs/${r2.data.id}/cancel`)).status).toBe(409);
    node.crash();
    node.running = null;
    await jobState(t.admin, r2.data.id, ["unknown"], 6000);
  });
});

describe("holds", () => {
  it("JOB-03 label limit → held(label_limit) → release with confirmation → completed", async () => {
    await t.admin.patch(`/printers/${printerId}`, { maxLabelsPerJob: 2 });
    const r = await print({ copies: 3 });
    expect(r.data.state).toBe("held");
    expect(r.data.holdReason).toBe("label_limit");
    expect(r.data.holdDetails).toEqual({ labelCount: 3, limit: 2 });
    expect((await t.admin.post(`/jobs/${r.data.id}/release`, {})).status).toBe(400);
    const rel = await t.admin.post(`/jobs/${r.data.id}/release`, { confirm: true });
    expect(rel.status).toBe(200);
    await jobState(t.admin, r.data.id, ["completed"]);
    await t.admin.patch(`/printers/${printerId}`, { maxLabelsPerJob: null });
  });

  it("JOB-03 media mismatch (fixed 100×150 doc on a 50×25 roll) → held → release with policy fit → completed", async () => {
    const doc: LabelDocument = {
      ...structuredClone(getQuickFormat("qf-text")!.document),
      size: { mode: "fixed", widthMm: 100, heightMm: 150 },
    };
    const r = await t.admin.post("/print", { document: doc, data: { text: "Versand" } });
    expect(r.data.state).toBe("held");
    expect(r.data.holdReason).toBe("media_mismatch");
    expect(r.data.holdDetails.mediaWidthMm).toBe(50);
    const rel = await t.admin.post(`/jobs/${r.data.id}/release`, { confirm: true, policy: "fit" });
    expect(rel.status).toBe(200);
    const j = await jobState(t.admin, r.data.id, ["completed"]);
    expect(j.labels[0].widthDots).toBe(400);
  });

  it("JOB-03 roll changed after rendering → held media_mismatch before dispatch", async () => {
    await t.admin.post(`/printers/${printerId}/pause`);
    const r = await print({});
    await jobState(t.admin, r.data.id, ["ready"]);
    const profiles = (await t.admin.get("/media-profiles")).data.items;
    const big = profiles.find((p: any) => p.widthMm === 57);
    const roll = await t.admin.put(`/printers/${printerId}/roll`, {
      newRoll: { profileId: big.id },
      previousRollState: "stock",
    });
    expect(roll.data.loadedRoll.profile.widthMm).toBe(57);
    await t.admin.post(`/printers/${printerId}/resume`);
    const h = await jobState(t.admin, r.data.id, ["held"]);
    expect(h.holdReason).toBe("media_mismatch");
    await t.admin.post(`/jobs/${h.id}/release`, { confirm: true });
    const j = await jobState(t.admin, h.id, ["completed"]);
    expect(j.labels[0].widthDots).toBe(Math.round((57 * 203) / 25.4));
    // back to the 50×25 test roll
    const testRoll = (await t.admin.get("/media-rolls?status=stock")).data.items.find(
      (x: any) => x.label === "Testrolle",
    );
    await t.admin.put(`/printers/${printerId}/roll`, { rollId: testRoll.id });
  });
});

describe("API", () => {
  it("INT-04 idempotency: same key + body → same job (200), different body → 409", async () => {
    const a = await print({}, { "Idempotency-Key": "k-1" });
    expect(a.status).toBe(201);
    const b = await print({}, { "Idempotency-Key": "k-1" });
    expect(b.status).toBe(200);
    expect(b.data.id).toBe(a.data.id);
    const c = await print({ copies: 2 }, { "Idempotency-Key": "k-1" });
    expect(c.status).toBe(409);
    expect(c.data.code).toBe("idempotency_conflict");
  });

  it("INT-02 validation errors are problem+json with diagnostics", async () => {
    const r = await t.admin.post("/print", { document: { format: "nope" } });
    expect(r.status).toBe(422);
    expect(r.headers.get("content-type")).toContain("application/problem+json");
    expect(r.data.code).toBe("validation_failed");
    expect(r.data.diagnostics.length).toBeGreaterThan(0);
    const r2 = await t.admin.post("/print", { template: "qf-text", document: {} });
    expect(r2.status).toBe(400);
    const r3 = await t.admin.post("/print", { template: "gibts-nicht" });
    expect(r3.status).toBe(404);
  });

  it("INT-02 /render returns PNG labels without printing", async () => {
    const r = await t.admin.post("/render", {
      template: "qf-text-qr",
      data: { text: "Kiste", qr: "https://example.org" },
      dpi: 203,
    });
    expect(r.status).toBe(200);
    expect(r.data.labels).toHaveLength(1);
    expect(r.data.labels[0].widthDots).toBe(400);
    const png = await t.admin.post("/render?format=png", { template: "qf-text", data: { text: "x" } });
    expect(png.headers.get("content-type")).toBe("image/png");
  });

  it("JOB-01 API key print: source api, scope print required, needs_confirmation hold on warnings", async () => {
    const k = await t.admin.post("/api-keys", { name: "ERP", scopes: ["print", "render"] });
    expect(k.status).toBe(201);
    expect(k.data.token).toMatch(/^tw_/);
    const api = t.client();
    api.bearer = k.data.token;
    const r = await api.post("/print", { template: "qf-text", data: { text: "API" } });
    expect(r.status).toBe(201);
    const j = await jobState(api, r.data.id, ["completed"]);
    expect(j.source).toBe("api");
    expect(j.apiKeyId).toBe(k.data.id);
    // warnings (font missing) + API default confirmWarnings=false → needs_confirmation
    const doc: LabelDocument = structuredClone(getQuickFormat("qf-text")!.document);
    (doc.pages[0]!.root.children[0] as { style: object }).style = {
      sizeMm: 6,
      font: { family: "Gibt Es Nicht" },
    };
    const w = await api.post("/print", { document: doc, data: { text: "Warnung" } });
    const h = await jobState(api, w.data.id, ["held"]);
    expect(h.holdReason).toBe("needs_confirmation");
    // api key without jobs:manage sees only own jobs
    const list = await api.get("/jobs");
    expect(list.data.items.every((x: any) => x.apiKeyId === k.data.id)).toBe(true);
    // missing scope
    const k2 = await t.admin.post("/api-keys", { name: "read", scopes: ["templates:read"] });
    const ro = t.client();
    ro.bearer = k2.data.token;
    expect((await ro.post("/print", { template: "qf-text" })).status).toBe(403);
  });

  it("JOB-04 job list is paginated newest first", async () => {
    const p1 = await t.admin.get("/jobs?limit=2");
    expect(p1.data.items).toHaveLength(2);
    expect(p1.data.nextCursor).toBeTruthy();
    const p2 = await t.admin.get(`/jobs?limit=2&cursor=${p1.data.nextCursor}`);
    expect(p2.data.items[0].createdAt <= p1.data.items[1].createdAt).toBe(true);
    expect(p2.data.items.map((x: any) => x.id)).not.toContain(p1.data.items[0].id);
  });
});
