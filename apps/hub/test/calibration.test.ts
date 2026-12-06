// M4: software calibration, output rotation, capability overrides via the hub API (PRN-02, spec 4 step 8, spec 8.2).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { calibrationDocument } from "@tagwerk/label-format";
import { bitmapsEqual, rotateBitmap, shiftBitmap } from "@tagwerk/render";
import { decodeMonoPng } from "@tagwerk/render/node";
import type { FakeNode } from "./helpers/fake-node.ts";
import { jobState, startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
let node: FakeNode;
let printerId: string;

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
  node.sendStatus("ready");
  await waitFor(
    async () => (await t.admin.get(`/printers/${printerId}`)).data,
    (p: any) => p.online && p.status.state === "ready",
  );
});

async function printPattern() {
  const roll = (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll.profile;
  const r = await t.admin.post("/print", {
    document: calibrationDocument(roll.widthMm, roll.lengthMm),
    data: {},
    printer: printerId,
    source: "studio",
  });
  expect(r.status).toBe(201);
  await jobState(t.admin, r.data.id, ["completed"]);
  return decodeMonoPng(t.hub.jobs.labelPng(t.hub.jobs.get(r.data.id)!, 0));
}

describe("calibration and overrides (M4)", () => {
  it("PRN-02 software offset X/Y moves the artifact by round(mm·dpi/25.4) dots", async () => {
    await t.admin.patch(`/printers/${printerId}`, {
      calibrationOffsetXMm: 0,
      calibrationOffsetYMm: 0,
      outputRotation: 0,
    });
    const base = await printPattern();
    const r = await t.admin.patch(`/printers/${printerId}`, {
      calibrationOffsetXMm: 1,
      calibrationOffsetYMm: -0.5,
    });
    expect(r.status).toBe(200);
    expect(r.data.calibrationOffsetXMm).toBe(1);
    const moved = await printPattern();
    expect(bitmapsEqual(moved, shiftBitmap(base, 8, -4))).toBe(true);
    await t.admin.patch(`/printers/${printerId}`, { calibrationOffsetXMm: 0, calibrationOffsetYMm: 0 });
  });

  it("PRN-02 output rotation 180 and auto-rotate direction are stored and applied", async () => {
    const base = await printPattern();
    const r = await t.admin.patch(`/printers/${printerId}`, {
      outputRotation: 180,
      autoRotateDirection: "ccw",
    });
    expect(r.data.outputRotation).toBe(180);
    expect(r.data.autoRotateDirection).toBe("ccw");
    const turned = await printPattern();
    expect(bitmapsEqual(turned, rotateBitmap(base, 180))).toBe(true);
    await t.admin.patch(`/printers/${printerId}`, { outputRotation: 0, autoRotateDirection: "cw" });
  });

  it("PRN-02 capability overrides are merged into the capabilities and sent to the node in printer.attach", async () => {
    const before = (await t.admin.get(`/printers/${printerId}`)).data.capabilities;
    const r = await t.admin.patch(`/printers/${printerId}`, {
      capabilityOverrides: { mediaAlignment: "center", cutter: true },
    });
    expect(r.status).toBe(200);
    expect(r.data.capabilityOverrides).toEqual({ mediaAlignment: "center", cutter: true });
    expect(r.data.capabilities.mediaAlignment).toBe("center");
    expect(r.data.capabilities.cutter).toBe(true);
    expect(r.data.capabilities.dpi).toBe(before.dpi);
    await node.waitFor(
      (m) =>
        m.t === "printer.attach" &&
        (m.p as any).printerId === printerId &&
        (m.p as any).capabilityOverrides?.mediaAlignment === "center",
    );
    // unknown keys are rejected, null removes all overrides
    expect(
      (await t.admin.patch(`/printers/${printerId}`, { capabilityOverrides: { speed: 3 } })).status,
    ).toBe(400);
    const cleared = await t.admin.patch(`/printers/${printerId}`, { capabilityOverrides: null });
    expect(cleared.data.capabilityOverrides).toBeNull();
    expect(cleared.data.capabilities.mediaAlignment).toBe(before.mediaAlignment);
  });
});
