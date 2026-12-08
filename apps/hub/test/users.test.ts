// User management and kiosk releases (spec 10.9/10.10, 12; D-172).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FakeNode } from "./helpers/fake-node.ts";
import { startTestHub, type Client, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
let node: FakeNode;
let printerId: string;

async function login(username: string, password: string): Promise<Client> {
  const c = t.client();
  const r = await c.post("/auth/login", { username, password });
  expect(r.status).toBe(200);
  return c;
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

describe("user management (ADM-02)", () => {
  it("ADM-02 role change, password reset and disabling take effect; sessions end", async () => {
    const u = await t.admin.post("/users", { username: "anna", password: "Anna-Pass-2026", role: "operator" });
    expect(u.status).toBe(201);
    const anna = await login("anna", "Anna-Pass-2026");
    expect((await anna.post("/templates", { name: "x", document: {} })).status).toBe(403);

    // role change applies on the next request of the running session
    const d = await t.admin.patch(`/users/${u.data.id}`, { role: "designer", displayName: "Anna B." });
    expect(d.status).toBe(200);
    expect(d.data).toMatchObject({ role: "designer", displayName: "Anna B.", disabled: false });
    expect((await anna.get("/auth/me")).data.permissions).toContain("templates:write");

    // password reset: weak passwords refused, then the old session is gone and the new password works
    expect((await t.admin.patch(`/users/${u.data.id}`, { password: "kurz" })).status).toBe(400);
    expect((await t.admin.patch(`/users/${u.data.id}`, { password: "Neues-Pass-2026" })).status).toBe(200);
    expect((await anna.get("/auth/me")).status).toBe(401);
    expect((await t.client().post("/auth/login", { username: "anna", password: "Anna-Pass-2026" })).status).toBe(401);
    const anna2 = await login("anna", "Neues-Pass-2026");

    // disable: session ends, login refused, listed only with includeDisabled; enable again
    expect((await t.admin.patch(`/users/${u.data.id}`, { disabled: true })).status).toBe(200);
    expect((await anna2.get("/auth/me")).status).toBe(401);
    expect((await t.client().post("/auth/login", { username: "anna", password: "Neues-Pass-2026" })).status).toBe(401);
    expect((await t.admin.get("/users")).data.items.map((x: any) => x.username)).not.toContain("anna");
    const all = (await t.admin.get("/users?includeDisabled=true")).data.items;
    expect(all.find((x: any) => x.username === "anna").disabled).toBe(true);
    expect((await t.admin.patch(`/users/${u.data.id}`, { disabled: false })).status).toBe(200);
    await login("anna", "Neues-Pass-2026");

    const audit = (await t.admin.get("/audit")).data.items.filter((x: any) => x.action === "user.update");
    expect(audit.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(audit)).not.toContain("Neues-Pass-2026");
  });

  it("ADM-02 the last admin can be neither demoted nor disabled", async () => {
    const me = (await t.admin.get("/auth/me")).data;
    const r = await t.admin.patch(`/users/${me.user?.id ?? me.id}`, { role: "operator" });
    expect(r.status).toBe(409);
    expect(r.data.code).toBe("last_admin");
    expect((await t.admin.patch(`/users/${me.user?.id ?? me.id}`, { disabled: true })).status).toBe(409);
  });
});

describe("kiosk (D-172, spec 12)", () => {
  it("12 a kiosk user prints only released templates on released printers and sees only those", async () => {
    expect((await t.admin.post("/users", { username: "werkbank", password: "Kiosk-Pass-2026", role: "kiosk" })).status).toBe(201);
    const k = await login("werkbank", "Kiosk-Pass-2026");
    const print = (body: Record<string, unknown>) => k.post("/print", { data: { text: "Mehl" }, printer: printerId, ...body });

    // nothing released yet: no printer
    expect((await k.get("/printers")).data.items).toEqual([]);
    expect((await print({ template: "qf-text" })).status).toBe(403);

    await t.admin.patch("/settings", { kioskPrinterIds: [printerId] });
    expect((await k.get("/printers")).data.items.map((p: any) => p.id)).toEqual([printerId]);
    // default: quick formats only
    expect((await k.get("/templates")).data.items.every((x: any) => x.kind === "quickformat")).toBe(true);
    expect((await print({ template: "qf-text" })).status).toBe(201);
    expect((await print({ document: { format: "tagwerk.label/1" } })).status).toBe(403);

    // own template released explicitly → only that one
    const tpl = await t.admin.post("/templates", {
      name: "Glas",
      document: {
        format: "tagwerk.label/1",
        size: { mode: "flexible", designWidthMm: 50, designHeightMm: 25 },
        fields: [{ key: "text", label: "Text", type: "text", required: true }],
        pages: [{ id: "p1", root: { id: "root", type: "frame", layout: { mode: "flow", direction: "column" }, children: [{ id: "t", type: "text", content: "{{text}}", flex: { grow: 1 } }] } }],
      },
    });
    expect(tpl.status).toBe(201);
    await t.admin.patch("/settings", { kioskTemplateIds: [tpl.data.id] });
    expect((await k.get("/templates")).data.items.map((x: any) => x.id)).toEqual([tpl.data.id]);
    expect((await print({ template: tpl.data.id })).status).toBe(201);
    expect((await print({ template: "qf-text" })).status).toBe(403);
    // batches go through the same check
    const b = await k.post("/print/batch", { items: [{ template: "qf-text", data: { text: "x" }, printer: printerId }] });
    expect(b.status).toBe(422);
    expect(b.data.items[0].code).toBe("forbidden");
  });
});
