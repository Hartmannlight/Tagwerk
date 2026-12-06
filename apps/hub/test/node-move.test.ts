// M3: pairing two nodes and moving a printer between them (NOD-01, PRN-05, spec 7.5, D-137).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeNode, VIRTUAL_CAPS } from "./helpers/fake-node.ts";
import { startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
const nodes: FakeNode[] = [];

async function pairNode(name: string): Promise<FakeNode> {
  const tok = await t.admin.post("/nodes/pairing-tokens", {});
  expect(tok.status).toBe(201);
  const r = await t
    .client()
    .post("/nodes/pair", { pairingToken: tok.data.token, name, platform: "linux/aarch64", version: "0.1.0" });
  expect(r.status).toBe(201);
  const n = new FakeNode(t.wsUrl, r.data.credential);
  nodes.push(n);
  return n;
}

const nodeIdOf = async (name: string): Promise<string> =>
  (await t.admin.get("/nodes")).data.items.find((n: any) => n.name === name).id;

const zebra = (localId: string) => ({
  localId,
  driver: "zebra-zpl",
  model: "ZTC GK420t",
  serial: "29J145001120",
  connection: { kind: "usb" as const, vendorId: 0x0a5f, productId: 0x0081, serial: "29J145001120" },
  capabilities: { ...VIRTUAL_CAPS, thermalTransfer: true },
  settingsSchema: { type: "object", properties: {} },
  actions: [],
});

beforeAll(async () => {
  t = await startTestHub();
});
afterAll(async () => {
  for (const n of nodes) n.close();
  await t.close();
});

describe("pairing and node move (M3)", () => {
  let a: FakeNode;
  let b: FakeNode;
  let printerId: string;
  const printer = async () => (await t.admin.get(`/printers/${printerId}`)).data;

  it("NOD-01 a pairing token is single-use; paired nodes connect and show up with platform and version", async () => {
    a = await pairNode("pi-werkstatt");
    b = await pairNode("pi-lager");
    const tok = await t.admin.post("/nodes/pairing-tokens", {});
    expect((await t.client().post("/nodes/pair", { pairingToken: tok.data.token, name: "x" })).status).toBe(
      201,
    );
    expect((await t.client().post("/nodes/pair", { pairingToken: tok.data.token, name: "y" })).status).toBe(
      401,
    );
    await a.connect({ discover: false });
    await b.connect({ discover: false });
    const list = (await t.admin.get("/nodes")).data.items;
    const pa = list.find((n: any) => n.name === "pi-werkstatt");
    expect(pa).toMatchObject({ kind: "remote", online: true, version: "0.0.0-test" });
  });

  it("PRN-05 a discovered USB printer is adopted on node A", async () => {
    a.send("printer.discovered", zebra("usb:2655:129:29J145001120"));
    const p = await waitFor(
      async () =>
        (await t.admin.get("/printers?all=true")).data.items.find((x: any) => x.serial === "29J145001120"),
      (x: any) => !!x,
    );
    printerId = p.id;
    expect((await t.admin.post(`/printers/${printerId}/adopt`, { name: "Zebra Werkstatt" })).status).toBe(
      200,
    );
    await a.waitFor((m) => m.t === "printer.attach" && (m.p as any).printerId === printerId);
    await t.admin.patch(`/printers/${printerId}`, { calibrationOffsetXMm: 0.7 });
    expect((await printer()).nodeId).toBe(await nodeIdOf("pi-werkstatt"));
  });

  it("PRN-05 reported by B while A still has it → stays at A and is marked as conflict", async () => {
    const nodeA = (await printer()).nodeId;
    b.send("printer.discovered", zebra("usb:2655:129:29J145001120"));
    const p = await waitFor(printer, (x: any) => x.nodeConflict !== null);
    expect(p.nodeId).toBe(nodeA);
    expect(b.received.some((m) => m.t === "printer.attach")).toBe(false);
  });

  it("PRN-05 A lets go (printer.gone) → the printer moves to B with its id, name and calibration; A gets printer.detach", async () => {
    a.send("printer.gone", { localId: "usb:2655:129:29J145001120" });
    await b.waitFor((m) => m.t === "printer.attach" && (m.p as any).printerId === printerId);
    await a.waitFor((m) => m.t === "printer.detach" && (m.p as any).printerId === printerId);
    const p = await printer();
    expect(p.nodeConflict).toBeNull();
    expect(p.name).toBe("Zebra Werkstatt");
    expect(p.calibrationOffsetXMm).toBe(0.7);
    expect(p.nodeId).toBe(await nodeIdOf("pi-lager"));
  });

  it("PRN-05 node B goes offline, the printer appears at A again → moves back immediately", async () => {
    b.close();
    await waitFor(
      async () => (await t.admin.get("/nodes")).data.items.find((n: any) => n.name === "pi-lager"),
      (n: any) => !n.online,
    );
    a.send("printer.discovered", zebra("usb:2655:129:29J145001120"));
    const idA = await nodeIdOf("pi-werkstatt");
    await waitFor(printer, (p: any) => p.nodeId === idA);
    await a.waitFor(
      (m) =>
        m.t === "printer.attach" &&
        (m.p as any).printerId === printerId &&
        a.received.filter((x) => x.t === "printer.attach").length >= 2,
    );
  });
});
