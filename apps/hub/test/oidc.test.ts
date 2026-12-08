// OIDC sign-in (spec 12: Authorization Code + PKCE, account by `sub`, roles from the group claim; D-174).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mapRole, parseRoleMap } from "../src/modules/auth/oidc.ts";
import { FakeOidc } from "./helpers/fake-oidc.ts";
import { startTestHub, type TestHub } from "./helpers/harness.ts";

let idp: FakeOidc;
let t: TestHub;

beforeAll(async () => {
  idp = await new FakeOidc().start();
  t = await startTestHub({
    oidcIssuer: idp.issuer,
    oidcClientId: idp.clientId,
    oidcAllowHttp: true,
    oidcName: "Firmen-Login",
    oidcRoleMap: "tw-admins=admin, tw-design=designer, tw-users=operator",
  });
});
afterAll(async () => {
  await t.close();
  idp.close();
});

const cookieOf = (res: Response, name: string) =>
  res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith(`${name}=`) && !c.endsWith("="));

/** Runs the browser part of the flow; returns where the hub finally sends the browser and the session cookie. */
async function signIn(opts: { dropStateCookie?: boolean } = {}) {
  const start = await fetch(`${t.base}/auth/oidc/login`, { redirect: "manual" });
  expect(start.status).toBe(302);
  const stateCookie = cookieOf(start, "tw_oidc");
  const authorize = await fetch(start.headers.get("location")!, { redirect: "manual" });
  expect(authorize.status).toBe(302);
  const cb = await fetch(authorize.headers.get("location")!, {
    redirect: "manual",
    headers: opts.dropStateCookie || !stateCookie ? {} : { cookie: stateCookie },
  });
  expect(cb.status).toBe(302);
  return { location: cb.headers.get("location")!, session: cookieOf(cb, "tw_session") };
}
async function me(session: string) {
  return (await fetch(`${t.base}/auth/me`, { headers: { cookie: session } })).json() as Promise<any>;
}

describe("OIDC (spec 12, D-174)", () => {
  it("D-174 role map: highest matching role wins, bad entries are refused", () => {
    const m = parseRoleMap("a=operator, b=admin,c = designer");
    expect(mapRole(m, ["a", "c"])).toBe("designer");
    expect(mapRole(m, ["b", "a"])).toBe("admin");
    expect(mapRole(m, ["x"])).toBeUndefined();
    expect(mapRole([], ["x"])).toBeNull();
    expect(() => parseRoleMap("a=chef")).toThrow(/ROLE_MAP/);
  });

  it("12 the login page learns about the provider", async () => {
    expect((await t.client().get("/auth/methods")).data).toEqual({ password: true, oidc: { name: "Firmen-Login" } });
  });

  it("12 code flow with PKCE creates the account by sub; roles follow the groups on every sign-in", async () => {
    idp.user = { sub: "kc-4711", preferred_username: "Erika.M", name: "Erika Mustermann", groups: ["tw-users", "tw-design"] };
    const first = await signIn();
    expect(first.location).toBe("/");
    const m1 = await me(first.session!);
    expect(m1.user).toMatchObject({ username: "erika.m", displayName: "Erika Mustermann", role: "designer" });
    const listed = (await t.admin.get("/users")).data.items.find((u: any) => u.id === m1.user.id);
    expect(listed.sso).toBe(true);

    // same sub, new groups → same account, new role
    idp.user = { ...idp.user, groups: ["tw-admins"] };
    const second = await signIn();
    const m2 = await me(second.session!);
    expect(m2.user.id).toBe(m1.user.id);
    expect(m2.user.role).toBe("admin");

    // an SSO account has no local password
    const local = await t.client().post("/auth/login", { username: "erika.m", password: "!oidc" });
    expect(local.status).toBe(401);

    // a disabled account cannot sign in through the provider either
    expect((await t.admin.patch(`/users/${m1.user.id}`, { disabled: true })).status).toBe(200);
    expect((await signIn()).location).toBe("/login?error=account_disabled");
  });

  it("12 accounts without a mapped group are refused; username clashes get a suffix", async () => {
    idp.user = { sub: "kc-9", preferred_username: "gast", groups: ["andere"] };
    const r = await signIn();
    expect(r).toEqual({ location: "/login?error=oidc_no_role", session: undefined });

    idp.user = { sub: "kc-10", preferred_username: "admin", groups: ["tw-users"] };
    const ok = await signIn();
    expect((await me(ok.session!)).user).toMatchObject({ username: "admin-2", role: "operator" });
  });

  it("12 a callback without the browser's state cookie is refused (login CSRF)", async () => {
    idp.user = { sub: "kc-11", preferred_username: "mallory", groups: ["tw-users"] };
    expect(await signIn({ dropStateCookie: true })).toEqual({ location: "/login?error=oidc_state", session: undefined });
  });
});
