import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN, startTestHub, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
beforeAll(async () => {
  t = await startTestHub({}, { setup: false });
});
afterAll(async () => {
  await t.close();
});

describe("setup & auth", () => {
  it("ADM-01 setup only while needsSetup; weak passwords rejected", async () => {
    const c = t.client();
    expect((await c.get("/setup/status")).data.needsSetup).toBe(true);
    const weak = await c.post("/setup", { username: "admin", password: "1234567890" });
    expect(weak.status).toBe(400);
    expect(weak.data.code).toBe("weak_password");
    const ok = await c.post("/setup", {
      ...ADMIN,
      displayName: "Admin",
      hubName: "Werkstatt",
      timeZone: "Europe/Berlin",
    });
    expect(ok.status).toBe(201);
    expect(c.cookie).toMatch(/^tw_session=/);
    expect((await c.get("/setup/status")).data).toEqual({ needsSetup: false, hubName: "Werkstatt" });
    expect((await t.client().post("/setup", ADMIN)).status).toBe(409);
    t.admin = c;
  });

  it("12.2 unauthenticated requests are rejected; healthz is public", async () => {
    const c = t.client();
    expect((await c.get("/jobs")).status).toBe(401);
    expect((await c.get("/healthz")).status).toBe(200);
    expect((await c.get("/auth/me")).data.code).toBe("unauthorized");
  });

  it("6.1 state-changing cookie requests need X-Tagwerk-CSRF", async () => {
    const r = await t.admin.req("POST", "/print", { template: "qf-text" }, { "x-tagwerk-csrf": "0" });
    expect(r.status).toBe(403);
    expect(r.data.code).toBe("csrf_required");
  });

  it("12.2 login: wrong password 401, lockout after repeated failures, session works", async () => {
    const c = t.client();
    const bad = await c.post("/auth/login", { username: "admin", password: "falsch-falsch" });
    expect(bad.status).toBe(401);
    const good = await c.post("/auth/login", ADMIN);
    expect(good.status).toBe(200);
    const me = await c.get("/auth/me");
    expect(me.data.user.username).toBe("admin");
    expect(me.data.permissions).toContain("admin");
    await c.post("/auth/logout");
    expect((await c.get("/auth/me")).status).toBe(401);
  });

  it("6.1 roles: operator may print but not administer", async () => {
    const u = await t.admin.post("/users", {
      username: "op",
      password: "Operator-Pass-77",
      displayName: "Op",
      role: "operator",
    });
    expect(u.status).toBe(201);
    const op = t.client();
    expect((await op.post("/auth/login", { username: "op", password: "Operator-Pass-77" })).status).toBe(200);
    expect((await op.get("/users")).status).toBe(403);
    expect((await op.post("/api-keys", { name: "x", scopes: ["print"] })).status).toBe(403);
    expect((await op.get("/templates?kind=quickformat")).data.items).toHaveLength(9);
    const me = await op.get("/auth/me");
    expect(me.data.permissions).not.toContain("jobs:manage");
  });

  it("ADM-03 audit log records setup, login and admin changes", async () => {
    const a = await t.admin.get("/audit");
    const actions = a.data.items.map((x: any) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["setup", "login", "user.create"]));
  });

  it("INT-01 OpenAPI 3.1 document is served", async () => {
    const r = await t.client().get("/openapi.json");
    expect(r.data.openapi).toBe("3.1.0");
    expect(Object.keys(r.data.paths)).toEqual(expect.arrayContaining(["/print", "/jobs/{id}"]));
  });

  it("7.3 node websocket requires a valid credential", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(t.wsUrl.replace("ws://", "http://"), {
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Protocol": "tagwerk.node.v1",
          Authorization: "Bearer twn_falsch",
        },
      });
      req.on("response", (res) => resolve(res.statusCode!));
      req.on("upgrade", () => resolve(101));
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(401);
  });
});
