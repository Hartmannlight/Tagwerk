// Statistics over the ledger (spec 5.5, 6 "Statistik", 10.8; D-173).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localDate, localMidnight } from "../src/modules/stats/service.ts";
import type { FakeNode } from "./helpers/fake-node.ts";
import { jobState, startTestHub, type TestHub } from "./helpers/harness.ts";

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

describe("statistics (CNT-01, spec 10.8)", () => {
  it("D-173 local days follow the hub time zone, DST included", () => {
    expect(new Date(localMidnight("2026-07-01", "Europe/Berlin")).toISOString()).toBe("2026-06-30T22:00:00.000Z");
    expect(new Date(localMidnight("2026-12-01", "Europe/Berlin")).toISOString()).toBe("2026-11-30T23:00:00.000Z");
    expect(localDate(Date.parse("2026-06-30T22:30:00Z"), "Europe/Berlin")).toBe("2026-07-01");
    expect(localDate(Date.parse("2026-06-30T22:30:00Z"), "UTC")).toBe("2026-06-30");
  });

  it("CNT-01 summary, breakdowns and roll forecast are computed from the ledger", async () => {
    const before = (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll;
    const r = await t.admin.post("/print", { template: "qf-text", data: { text: "Statistik" }, printer: printerId, copies: 3 });
    expect(r.status).toBe(201);
    await jobState(t.admin, r.data.id, ["completed"]);

    const s = await t.admin.get("/stats/summary");
    expect(s.status).toBe(200);
    expect(s.data.perDay).toHaveLength(30);
    expect(s.data).toMatchObject({ total: 3, printed: 3, unknown: 0, timeZone: "Europe/Berlin" });
    expect(s.data.perDay.at(-1)).toMatchObject({ printed: 3 });
    expect(s.data.avgPerDay).toBe(0.1);

    const byPrinter = await t.admin.get("/stats/breakdown?by=printer");
    expect(byPrinter.data.items).toEqual([expect.objectContaining({ key: printerId, total: 3 })]);
    expect(byPrinter.data.items[0].name).not.toBe(printerId);
    const bySource = await t.admin.get("/stats/breakdown?by=source");
    expect(bySource.data.items).toEqual([expect.objectContaining({ key: "studio", name: "studio", total: 3 })]);
    const byUser = await t.admin.get("/stats/breakdown?by=user");
    expect(byUser.data.items[0].name).toBe("Admin");

    // an earlier period has nothing; bad periods are refused
    expect((await t.admin.get("/stats/summary?from=2020-01-01&to=2020-01-31")).data).toMatchObject({ total: 0 });
    expect((await t.admin.get("/stats/summary?from=2020-02-01&to=2020-01-01")).status).toBe(400);
    expect((await t.admin.get("/stats/summary?from=gestern")).status).toBe(400);

    if (before) {
      const rolls = (await t.admin.get("/stats/rolls")).data;
      const roll = rolls.loaded.find((x: any) => x.id === before.id);
      expect(roll.perDay).toBeGreaterThan(0);
      expect(roll.emptyInDays).toBe(Math.floor(roll.remaining / roll.perDay));
    }
  });

  it("6.1 stats need stats:read (kiosk has none)", async () => {
    await t.admin.post("/users", { username: "kiosk1", password: "Kiosk-Pass-2026", role: "kiosk" });
    const k = t.client();
    expect((await k.post("/auth/login", { username: "kiosk1", password: "Kiosk-Pass-2026" })).status).toBe(200);
    expect((await k.get("/stats/summary")).status).toBe(403);
  });
});
