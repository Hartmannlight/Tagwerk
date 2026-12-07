// M8 integration (spec 6.3, 6.5, 6.6, 5.4, 12): targets, API keys, webhooks, raw ZPL, PDF rendering.
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "../src/db/index.ts";
import { isPrivateAddress, signature } from "../src/modules/webhooks/service.ts";
import type { FakeNode } from "./helpers/fake-node.ts";
import { Client, jobState, startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
let node: FakeNode;
let printerId: string;

// ------------------------------------------------------------------------------------------------ webhook receiver
interface Received {
  headers: IncomingMessage["headers"];
  body: string;
}
let receiver: Server;
let receiverUrl: string;
let received: Received[] = [];
let respondWith = 200;

const INVENTAR = {
  format: "tagwerk.label/1",
  meta: { name: "Inventar" },
  size: { mode: "flexible", designWidthMm: 50, designHeightMm: 25, minHeightMm: 12 },
  orientation: "landscape",
  fields: [
    { key: "name", label: "Bezeichnung", type: "text", required: true, sample: "Akkuschrauber" },
    { key: "id", label: "Inventar-Nr.", type: "text", required: true, pattern: "^[A-Z0-9-]{3,20}$", sample: "INV-00423" },
    { key: "place", label: "Ort", type: "text", required: false, sample: "Keller / Regal 2" },
  ],
  pages: [
    {
      id: "p1",
      root: {
        id: "root",
        type: "frame",
        padding: 1.5,
        layout: { mode: "flow", direction: "row", gap: 1.5, align: "stretch" },
        children: [
          { id: "qr", type: "barcode", symbology: "qr", value: "{{id}}", flex: { aspectRatio: 1 } },
          {
            id: "col",
            type: "frame",
            flex: { grow: 1, shrink: 1, basis: 0 },
            layout: { mode: "flow", direction: "column", gap: 0.5 },
            children: [
              { id: "t", type: "text", content: "{{name}}", flex: { grow: 1 }, style: { font: { family: "Inter", weight: 700 }, sizeMm: 6 }, fit: { mode: "both", minSizeMm: 2, maxSizeMm: 9 }, maxLines: 2 },
              { id: "i", type: "text", content: "{{id}}", style: { font: { family: "JetBrains Mono" }, sizeMm: 2.8 }, fit: { mode: "none" } },
              { id: "o", type: "text", content: "{{place}}", style: { sizeMm: 2.4 }, visibleWhen: { labelHeightMm: { min: 20 } } },
            ],
          },
        ],
      },
    },
  ],
};

async function apiKey(scopes: string[], extra: Record<string, unknown> = {}): Promise<Client> {
  const r = await t.admin.post("/api-keys", { name: `k-${scopes.join("+")}-${Date.now() % 100000}`, scopes, ...extra });
  expect(r.status).toBe(201);
  expect(r.data.token).toMatch(/^tw_[0-9A-Za-z]{43}$/);
  const c = t.client();
  c.bearer = r.data.token;
  (c as Client & { keyId?: string }).keyId = r.data.id;
  return c;
}

async function loadedProfileId(): Promise<string> {
  return (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll.profile.id;
}
async function loadProfile(profileId: string) {
  const r = await t.admin.put(`/printers/${printerId}/roll`, { newRoll: { profileId }, previousRollState: "stock" });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = respondWith;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/hook`;

  t = await startTestHub();
  node = t.node();
  await node.connect();
  printerId = await node.attachedPrinter();
  expect((await t.admin.post("/templates", { name: "Inventar", document: INVENTAR })).status).toBe(201);
});
afterAll(async () => {
  await t.close();
  await new Promise((r) => receiver.close(r));
});
beforeEach(async () => {
  node.behavior = "ok";
  respondWith = 200;
  if (node.ws.readyState !== node.ws.OPEN) await node.connect();
  node.sendStatus("ready");
  await waitFor(
    async () => (await t.admin.get(`/printers/${printerId}`)).data,
    (p: any) => p.online && p.status.state === "ready",
  );
});

// ------------------------------------------------------------------------------------------------ targets
describe("INT-03 targets (spec 5.4)", () => {
  it("CRUD with slug rules; printing to a target routes to its first fitting printer", async () => {
    const bad = await t.admin.post("/targets", { slug: "Werk Statt", name: "x", printerIds: [printerId] });
    expect(bad.status).toBe(422);
    const r = await t.admin.post("/targets", { slug: "buero", name: "Büro", printerIds: [printerId] });
    expect(r.status).toBe(201);
    expect((await t.admin.post("/targets", { slug: "buero", name: "dup", printerIds: [printerId] })).status).toBe(409);
    expect((await t.admin.get("/targets")).data.items.map((x: any) => x.slug)).toContain("buero");
    expect((await t.admin.patch(`/targets/${r.data.id}`, { name: "Büro 2" })).data.name).toBe("Büro 2");

    const job = await t.admin.post("/print", { template: "inventar", target: "buero", data: { name: "Lampe", id: "INV-1" } });
    expect(job.status).toBe(201);
    expect(job.data.printer.id).toBe(printerId);
    await jobState(t.admin, job.data.id, ["completed"]);
    const row = t.hub.db.select().from(schema.jobs).where(eq(schema.jobs.id, job.data.id)).get()!;
    expect(row.targetId).toBe(r.data.id);

    expect((await t.admin.post("/print", { template: "inventar", target: "gibtsnicht", data: { name: "x", id: "INV-1" } })).status).toBe(404);
    expect((await t.admin.post("/print", { template: "inventar", target: "buero", printer: printerId, data: { name: "x", id: "INV-1" } })).status).toBe(400);
    expect((await t.admin.req("DELETE", `/targets/${r.data.id}`)).status).toBe(204);
  });

  it("no printer with the target's media profile loaded → hold no_printer_for_target; release after the roll change prints", async () => {
    const original = await loadedProfileId();
    const profiles = (await t.admin.get("/media-profiles")).data.items as { id: string; widthMm: number; lengthMm: number | null }[];
    const other = profiles.find((p) => p.id !== original && p.widthMm <= 100 && p.lengthMm !== null)!;
    const tg = await t.admin.post("/targets", { slug: "versand", name: "Versand", mediaProfileId: other.id, printerIds: [printerId] });
    expect(tg.status).toBe(201);
    const job = await t.admin.post("/print", { template: "inventar", target: "versand", data: { name: "Paket", id: "INV-2" } });
    expect(job.status).toBe(201);
    expect(job.data.state).toBe("held");
    expect(job.data.holdReason).toBe("no_printer_for_target");
    // still no fitting printer → release refused
    expect((await t.admin.post(`/jobs/${job.data.id}/release`, { confirm: true })).status).toBe(409);
    await loadProfile(other.id);
    const rel = await t.admin.post(`/jobs/${job.data.id}/release`, { confirm: true });
    expect(rel.status).toBe(200);
    await jobState(t.admin, job.data.id, ["completed"]);
    await loadProfile(original);
  });
});

// ------------------------------------------------------------------------------------------------ api keys
describe("API keys (spec 6.1, 12)", () => {
  it("list without token, scopes enforced, revocation, restriction to targets", async () => {
    const tg = await t.admin.post("/targets", { slug: "lager", name: "Lager", printerIds: [printerId] });
    const tg2 = await t.admin.post("/targets", { slug: "keller", name: "Keller", printerIds: [printerId] });
    const k = await apiKey(["print"], { targetIds: [tg.data.id] });
    const list = await t.admin.get("/api-keys");
    const entry = list.data.items.find((x: any) => x.id === (k as any).keyId);
    expect(entry).toMatchObject({ scopes: ["print"], targetIds: [tg.data.id], revokedAt: null });
    expect(JSON.stringify(list.data)).not.toContain(k.bearer);
    expect(entry.tokenPrefix).toBe(k.bearer.slice(3, 11));

    const data = { name: "Kiste", id: "INV-3" };
    expect((await k.post("/print", { template: "inventar", target: "lager", data })).status).toBe(201);
    expect((await k.post("/print", { template: "inventar", target: "keller", data })).status).toBe(403);
    expect((await k.post("/print", { template: "inventar", printer: printerId, data })).status).toBe(403);
    // reading targets is allowed for keys that may print; managing them is not
    expect((await k.get("/targets")).status).toBe(200);
    expect((await k.post("/targets", { slug: "x", name: "x", printerIds: [printerId] })).status).toBe(403);
    expect((await k.get("/api-keys")).status).toBe(403);
    // no render scope
    expect((await k.post("/render", { template: "inventar", data })).status).toBe(403);

    const rev = await t.admin.req("DELETE", `/api-keys/${(k as any).keyId}`);
    expect(rev.status).toBe(200);
    expect(rev.data.revokedAt).toBeTruthy();
    expect((await k.post("/print", { template: "inventar", target: "lager", data })).status).toBe(401);
    await t.admin.req("DELETE", `/targets/${tg2.data.id}`);
  });

  it("spec 6.3 contract warning names the API keys that used the template", async () => {
    const tpl = await t.admin.post("/templates", { name: "Vertrag", document: INVENTAR });
    const k = await apiKey(["print"]);
    const job = await k.post("/print", { template: tpl.data.id, data: { name: "X", id: "INV-9" } });
    await jobState(t.admin, job.data.id, ["completed"]);
    const clients = await t.admin.get(`/templates/${tpl.data.id}/clients`);
    expect(clients.data.items).toEqual([expect.objectContaining({ id: (k as any).keyId, jobs: 1 })]);
    const doc = { ...INVENTAR, fields: [...INVENTAR.fields, { key: "extra", label: "Extra", type: "text", required: true }] };
    const put = await t.admin.req("PUT", `/templates/${tpl.data.id}`, { document: doc, expectedVersion: 1, changeNote: "Feld extra" });
    expect(put.status).toBe(200);
    expect(put.data.contractChanged).toBe(true);
    expect(put.data.affectedClients).toEqual([clients.data.items[0].name]);
    expect((await k.get(`/templates/${tpl.data.id}/clients`)).status).toBe(403);
  });

  it("spec 6.2 rate limit per key → 429 with Retry-After", async () => {
    await t.admin.patch("/settings", { apiKeyRateLimitPerMinute: 3 });
    try {
      const k = await apiKey(["templates:read"]);
      for (let i = 0; i < 3; i++) expect((await k.get("/templates")).status).toBe(200);
      const r = await k.get("/templates");
      expect(r.status).toBe(429);
      expect(r.data.code).toBe("rate_limited");
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      await t.admin.patch("/settings", { apiKeyRateLimitPerMinute: 600 });
    }
  });

  it("AI-print confirmation (spec 11.1): jobs of a key with confirmPrints are held after rendering until released", async () => {
    const k = await apiKey(["print"], { confirmPrints: true });
    const r = await k.post("/print", { template: "inventar", data: { name: "Bohrer", id: "INV-4" } });
    expect(r.status).toBe(201);
    const held = await jobState(t.admin, r.data.id, ["held"]);
    expect(held.holdReason).toBe("needs_confirmation");
    expect(held.holdDetails.confirmPrint).toBe(true);
    expect(node.printed.find((p) => p.jobId === r.data.id)).toBeUndefined();
    expect((await t.admin.post(`/jobs/${r.data.id}/release`, { confirm: true })).status).toBe(200);
    await jobState(t.admin, r.data.id, ["completed"]);
  });
});

// ------------------------------------------------------------------------------------------------ webhooks
describe("INT-05 webhooks (spec 6.5)", () => {
  it("6.6 example: API key prints to a target with Idempotency-Key, webhook job.updated completed with valid signature; replay 200, conflict 409", async () => {
    const tg = await t.admin.post("/targets", { slug: "werkstatt", name: "Werkstatt", printerIds: [printerId] });
    expect(tg.status).toBe(201);
    const wh = await t.admin.post("/webhooks", { name: "ERP", url: receiverUrl, events: ["job.updated"] });
    expect(wh.status).toBe(201);
    const secret: string = wh.data.secret;
    expect(secret).toMatch(/^whsec_/);
    // the secret is stored encrypted and never returned again
    const row = t.hub.db.select().from(schema.webhooks).where(eq(schema.webhooks.id, wh.data.id)).get()!;
    expect(row.secretEnc).not.toContain(secret.slice(6));
    expect(JSON.stringify((await t.admin.get(`/webhooks/${wh.data.id}`)).data)).not.toContain(secret);

    const k = await apiKey(["print"]);
    received = [];
    const body = { template: "inventar", target: "werkstatt", data: { name: "Akkuschrauber", id: "INV-00423", place: "Keller" } };
    const r = await k.post("/print", body, { "Idempotency-Key": "item-4711-label-1" });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ state: "queued", labelCount: 1 });
    expect(r.data.id).toMatch(/^job_/);
    // replay: same job, 200
    const again = await k.post("/print", body, { "Idempotency-Key": "item-4711-label-1" });
    expect(again.status).toBe(200);
    expect(again.data.id).toBe(r.data.id);
    // same key, different content → 409
    const clash = await k.post("/print", { ...body, data: { ...body.data, place: "Dach" } }, { "Idempotency-Key": "item-4711-label-1" });
    expect(clash.status).toBe(409);
    expect(clash.data.code).toBe("idempotency_conflict");

    await jobState(t.admin, r.data.id, ["completed"]);
    await t.hub.webhooks.idle();
    const hit = await waitFor(
      () => received.map((x) => ({ x, b: JSON.parse(x.body) })).find(({ b }) => b.type === "job.updated" && b.data.id === r.data.id && b.data.state === "completed"),
      (v) => !!v,
    );
    const { x, b } = hit!;
    expect(x.headers["content-type"]).toBe("application/json");
    expect(x.headers["tagwerk-event-id"]).toBe(b.id);
    const sig = String(x.headers["tagwerk-signature"]);
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig)!;
    expect(m).toBeTruthy();
    const expected = createHmac("sha256", secret).update(`${m[1]}.${x.body}`).digest("hex");
    expect(m[2]).toBe(expected);
    expect(Math.abs(Date.now() / 1000 - Number(m[1]))).toBeLessThan(60);
    // only subscribed types arrive
    expect(received.every((y) => JSON.parse(y.body).type === "job.updated")).toBe(true);
    await t.admin.req("DELETE", `/webhooks/${wh.data.id}`);
  });

  it("test delivery, failure with exponential retry, manual redelivery", async () => {
    const wh = await t.admin.post("/webhooks", { name: "Flaky", url: receiverUrl, events: ["*"] });
    received = [];
    const test = await t.admin.post(`/webhooks/${wh.data.id}/test`);
    expect(test.data).toMatchObject({ ok: true, status: 200 });
    expect(JSON.parse(received.at(-1)!.body).type).toBe("webhook.test");

    respondWith = 500;
    received = [];
    t.hub.bus.emit("template.updated", { id: "inventar", version: 99 });
    await t.hub.webhooks.idle();
    const dl = (await t.admin.get(`/webhooks/${wh.data.id}/deliveries`)).data.items as any[];
    const d = dl.find((x) => x.eventType === "template.updated")!;
    expect(d).toMatchObject({ state: "pending", attempt: 1, responseStatus: 500, error: "http_500" });
    const wait = new Date(d.nextAttemptAt).getTime() - Date.now();
    expect(wait).toBeGreaterThan(25_000);
    expect(wait).toBeLessThanOrEqual(30_000);
    expect((await t.admin.get(`/webhooks/${wh.data.id}`)).data.lastDelivery.state).toBe("pending");

    respondWith = 204;
    const re = await t.admin.post(`/webhooks/${wh.data.id}/deliveries/${d.id}/redeliver`);
    expect(re.status).toBe(200);
    await t.hub.webhooks.idle();
    const after = (await t.admin.get(`/webhooks/${wh.data.id}/deliveries`)).data.items.find((x: any) => x.id === d.id);
    expect(after).toMatchObject({ state: "delivered", responseStatus: 204 });
    await t.admin.req("DELETE", `/webhooks/${wh.data.id}`);
  });

  it("only http(s) URLs; private targets can be blocked by the admin; signature helper", async () => {
    expect((await t.admin.post("/webhooks", { name: "x", url: "ftp://example.org/x", events: ["*"] })).status).toBe(422);
    expect((await t.admin.post("/webhooks", { name: "x", url: "http://u:p@example.org/x", events: ["*"] })).status).toBe(422);
    const wh = await t.admin.post("/webhooks", { name: "Lokal", url: receiverUrl, events: ["*"] });
    await t.admin.patch("/settings", { allowPrivateWebhookTargets: false });
    try {
      const r = await t.admin.post(`/webhooks/${wh.data.id}/test`);
      expect(r.data).toMatchObject({ ok: false, error: "private_target_blocked" });
    } finally {
      await t.admin.patch("/settings", { allowPrivateWebhookTargets: true });
      await t.admin.req("DELETE", `/webhooks/${wh.data.id}`);
    }
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.10", "172.20.0.1", "169.254.1.1", "::1", "fd00::1", "::ffff:192.168.1.1"])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "172.32.0.1", "2001:db8::1"]) expect(isPrivateAddress(ip), ip).toBe(false);
    expect(signature("s", "{}", 1)).toBe(`t=1,v1=${createHmac("sha256", "s").update("1.{}").digest("hex")}`);
  });

  it("webhook management requires admin", async () => {
    const k = await apiKey(["print", "render"]);
    expect((await k.get("/webhooks")).status).toBe(403);
    expect((await k.post("/webhooks", { name: "x", url: receiverUrl, events: ["*"] })).status).toBe(403);
  });
});

// ------------------------------------------------------------------------------------------------ raw + pdf
describe("raw ZPL and PDF rendering (spec 6.3)", () => {
  it("POST /print/raw needs print:raw; ZPL arrives unchanged × copies at the node, label count estimated from ^XA", async () => {
    const zpl = "^XA^FO20,20^A0N,30,30^FDRaw 1^FS^XZ\n^XA^FO20,20^FDRaw 2^FS^XZ\n";
    const k = await apiKey(["print"]);
    expect((await k.post("/print/raw", { zpl })).status).toBe(403);
    const r = await t.admin.post("/print/raw", { printer: printerId, zpl, copies: 2 });
    expect(r.status).toBe(201);
    expect(r.data.labelCount).toBe(4);
    const j = await jobState(t.admin, r.data.id, ["completed"]);
    expect(j.labelsDone).toBe(4);
    const got = node.raw.find((x) => x.jobId === r.data.id)!;
    expect(got.t).toBe("job.raw");
    expect(got.text).toBe(zpl + zpl);
    expect((await t.admin.post("/print/raw", { zpl: "kein zpl" })).status).toBe(422);
  });

  it("POST /render?format=pdf: one page per label in real size", async () => {
    const r = await t.admin.post("/render?format=pdf", {
      template: "inventar",
      records: [
        { name: "A", id: "INV-10" },
        { name: "B", id: "INV-11" },
      ],
      printer: printerId,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/pdf");
    const text = r.data as string;
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("/Count 2");
    const boxes = [...text.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(boxes).toHaveLength(2);
    // loaded test roll 50 × 25 mm → 141.7 × 70.9 pt (dot-rounded)
    const mm = (pt: number) => (pt / 72) * 25.4;
    const roll = (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll.profile;
    expect(mm(boxes[0]![0]!)).toBeCloseTo(roll.widthMm, 0);
    expect(mm(boxes[0]![1]!)).toBeCloseTo(roll.lengthMm, 0);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
  });
});
