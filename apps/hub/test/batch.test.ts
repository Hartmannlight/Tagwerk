// Label sets (D-169, spec 6.3 POST /print/batch, /batches, /render/batch).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { HubEvent } from "../src/modules/events/bus.ts";
import type { FakeNode } from "./helpers/fake-node.ts";
import { jobState, startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
let node: FakeNode;
let printerId: string;

const item = (text: string, extra: Record<string, unknown> = {}) => ({ template: "qf-text", data: { text }, ...extra });

async function batchState(id: string, states: string[]) {
  return waitFor(
    async () => (await t.admin.get(`/batches/${id}`)).data,
    (b: any) => states.includes(b.state),
    8000,
  );
}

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
  if (node.ws.readyState !== node.ws.OPEN) await node.connect();
  node.sendStatus("ready");
  await waitFor(
    async () => (await t.admin.get(`/printers/${printerId}`)).data,
    (p: any) => p.online && p.status.state === "ready",
  );
});

describe("BAT label sets (D-169)", () => {
  it("BAT-01 a set prints in the order sent on one printer; batch.completed fires once", async () => {
    const events: HubEvent[] = [];
    const off = t.hub.bus.subscribe((e) => {
      if (e.type.startsWith("batch.")) events.push(e);
    });
    await t.admin.post(`/printers/${printerId}/pause`);
    node.printed = [];
    // the first label is the most work to render – it must still come out first
    const long = "Server srv-db-01 Rack A3 HE 12 ".repeat(6);
    const r = await t.admin.post("/print/batch", {
      title: "srv-db-01",
      items: [item(long), item("PSU1"), item("PSU2", { copies: 2 }), item("IPMI")],
    });
    expect(r.status).toBe(201);
    expect(r.data.id).toMatch(/^bat_/);
    expect(r.data.jobCount).toBe(4);
    expect(r.data.labelCount).toBe(5);
    expect(r.data.jobs.map((j: any) => j.batchIndex)).toEqual([0, 1, 2, 3]);
    expect(r.data.jobs[1].title).toBe("srv-db-01 · 2/4");
    await Promise.all(r.data.jobs.map((j: any) => jobState(t.admin, j.id, ["ready"])));
    await t.admin.post(`/printers/${printerId}/resume`);
    const done = await batchState(r.data.id, ["completed"]);
    expect(done.labelsDone).toBe(5);
    expect(done.finishedAt).not.toBeNull();
    expect(node.printed.map((p) => p.jobId)).toEqual(r.data.jobs.map((j: any) => j.id));
    await waitFor(async () => events.filter((e) => e.type === "batch.completed").length, (n) => n === 1);
    expect(events.map((e) => e.type)).toEqual(["batch.created", "batch.completed"]);
    expect(events[1]!.payload.id).toBe(r.data.id);
    off();

    const list = await t.admin.get("/batches?q=srv-db");
    expect(list.data.items.map((b: any) => b.id)).toContain(r.data.id);
  });

  it("BAT-02 a set is checked as a whole: one invalid item → 422 with its index, no job created", async () => {
    const before = (await t.admin.get("/jobs?limit=100")).data.items.length;
    const r = await t.admin.post("/print/batch", {
      items: [item("ok"), { template: "gibts-nicht" }, item("ok"), item("x", { printer: "prn_gibtsnicht" })],
    });
    expect(r.status).toBe(422);
    expect(r.data.code).toBe("batch_invalid");
    expect(r.data.items.map((i: any) => i.index)).toEqual([1, 3]);
    expect(r.data.items[0].code).toBe("not_found");
    expect(r.data.errors[0].path).toBe("items[1]");
    expect((await t.admin.get("/jobs?limit=100")).data.items.length).toBe(before);
    expect((await t.admin.post("/print/batch", { items: [] })).status).toBe(400);
  });

  it("BAT-03 held items are released and canceled as a set; reprint creates a new set", async () => {
    await t.admin.patch(`/printers/${printerId}`, { maxLabelsPerJob: 2 });
    const r = await t.admin.post("/print/batch", {
      title: "Kabel",
      items: [item("A", { copies: 3 }), item("B", { copies: 3 })],
    });
    expect(r.status).toBe(201);
    expect(r.data.state).toBe("held");
    expect(r.data.counts.held).toBe(2);
    expect((await t.admin.post(`/batches/${r.data.id}/release`, {})).status).toBe(400);
    const rel = await t.admin.post(`/batches/${r.data.id}/release`, { confirm: true });
    expect(rel.status).toBe(200);
    expect(rel.data.released).toHaveLength(2);
    await batchState(r.data.id, ["completed"]);
    await t.admin.patch(`/printers/${printerId}`, { maxLabelsPerJob: null });

    const rp = await t.admin.post(`/batches/${r.data.id}/reprint`, { confirm: true });
    expect(rp.status).toBe(201);
    expect(rp.data.reprintOf).toBe(r.data.id);
    expect(rp.data.source).toBe("reprint");
    expect(rp.data.jobCount).toBe(2);
    await batchState(rp.data.id, ["completed"]);

    await t.admin.post(`/printers/${printerId}/pause`);
    const c = await t.admin.post("/print/batch", { items: [item("X"), item("Y")] });
    await Promise.all(c.data.jobs.map((j: any) => jobState(t.admin, j.id, ["ready"])));
    const can = await t.admin.post(`/batches/${c.data.id}/cancel`);
    expect(can.status).toBe(200);
    expect(can.data.canceled).toEqual([c.data.jobs[1].id, c.data.jobs[0].id]);
    expect(can.data.batch.state).toBe("finished_with_errors");
    await t.admin.post(`/printers/${printerId}/resume`);
  });

  it("BAT-04 idempotency: same key + body → same set (200), different body → 409", async () => {
    const body = { items: [item("I1")] };
    const a = await t.admin.post("/print/batch", body, { "Idempotency-Key": "set-1" });
    expect(a.status).toBe(201);
    const b = await t.admin.post("/print/batch", body, { "Idempotency-Key": "set-1" });
    expect(b.status).toBe(200);
    expect(b.data.id).toBe(a.data.id);
    expect(b.data.jobCount).toBe(1);
    const c = await t.admin.post("/print/batch", { items: [item("I2")] }, { "Idempotency-Key": "set-1" });
    expect(c.status).toBe(409);
    await batchState(a.data.id, ["completed"]);
  });

  it("BAT-05 /render/batch: JSON per item, or one PDF with one page per label", async () => {
    const j = await t.admin.post("/render/batch", { items: [item("A"), item("B", { copies: 2 })] });
    expect(j.status).toBe(200);
    expect(j.data.items).toHaveLength(2);
    expect(j.data.items[0].labels[0].png.length).toBeGreaterThan(100);
    const pdf = await t.admin.post("/render/batch?format=pdf", { items: [item("A"), item("B")] });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toContain("application/pdf");
    const text = pdf.data as string;
    expect(text.startsWith("%PDF-")).toBe(true);
    expect(text).toContain("/Count 2");
    const bad = await t.admin.post("/render/batch", { items: [item("A"), { template: "nope" }] });
    expect(bad.status).toBe(422);
    expect(bad.data.items[0].index).toBe(1);
  });

  it("REP-02 a template with a list field: render per element, list errors name the element", async () => {
    const document = {
      format: "tagwerk.label/1",
      meta: { name: "Ports" },
      size: { mode: "fixed", widthMm: 50, heightMm: 25 },
      orientation: "any",
      fields: [
        { key: "host", label: "Host", type: "text", required: true },
        { key: "ports", label: "Port", type: "list", required: true, max: 6, itemFields: [{ key: "name", label: "Name", type: "text", required: true }] },
      ],
      pages: [
        {
          id: "p1",
          root: {
            id: "root",
            type: "frame",
            padding: 0,
            layout: { mode: "flow", direction: "row", dividers: { widthMm: 0.2, role: "cut" } },
            repeat: { field: "ports" },
            children: [{ id: "t", type: "text", content: "{{host}} {{item.name}}", flex: { grow: 1, basis: 0 } }],
          },
        },
      ],
    };
    const tpl = await t.admin.post("/templates", { name: "Ports", document });
    expect(tpl.status).toBe(201);
    const ok = await t.admin.post("/render", { template: tpl.data.id, data: { host: "srv1", ports: [{ name: "eth0" }, { name: "eth1" }] } });
    expect(ok.status).toBe(200);
    const bad = await t.admin.post("/render", { template: tpl.data.id, data: { host: "srv1", ports: [{ name: "eth0" }, {}] } });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.data)).toContain("ports[1].name");
    const schema = await t.admin.get(`/templates/${tpl.data.id}/fields?format=jsonschema`);
    expect(schema.data.properties.ports.type).toBe("array");
  });
});
