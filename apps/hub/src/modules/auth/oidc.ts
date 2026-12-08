// OIDC sign-in (spec 12: Authorization Code + PKCE, account by `sub`, roles from a group claim; D-174).
// The flow state (PKCE verifier, nonce) lives in memory for 10 minutes and is bound to the browser by a cookie
// holding the `state` value, so a callback started in another browser is refused (login CSRF).
import * as oidc from "openid-client";
import type { Config } from "../../config.ts";
import { AppError } from "../../lib/errors.ts";
import type { Role } from "./service.ts";

const RANK: Record<Role, number> = { kiosk: 1, operator: 2, designer: 3, admin: 4 };
const FLOW_TTL_MS = 10 * 60_000;

export interface OidcIdentity {
  sub: string;
  username: string;
  displayName: string;
  locale?: string;
  /** mapped role; null when no role map is configured */
  role: Role | null;
  groups: string[];
}

/** "a=admin, b = operator" → [["a","admin"],["b","operator"]]; unknown roles are a configuration error. */
export function parseRoleMap(raw: string | undefined): [string, Role][] {
  if (!raw?.trim()) return [];
  return raw.split(",").map((pair) => {
    const i = pair.lastIndexOf("=");
    const group = pair.slice(0, i).trim();
    const role = pair.slice(i + 1).trim() as Role;
    if (i < 1 || !(role in RANK)) throw new Error(`TAGWERK_OIDC_ROLE_MAP: invalid entry "${pair.trim()}"`);
    return [group, role];
  });
}

/** Highest role among the user's groups; null if the map is empty, undefined if nothing matched. */
export function mapRole(map: [string, Role][], groups: string[]): Role | null | undefined {
  if (!map.length) return null;
  let best: Role | undefined;
  for (const [g, r] of map) if (groups.includes(g) && (!best || RANK[r] > RANK[best])) best = r;
  return best;
}

function claimGroups(claims: Record<string, unknown>, path: string): string[] {
  // dotted paths for nested claims, e.g. "realm_access.roles" (Keycloak)
  let v: unknown = claims;
  for (const k of path.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") return v.split(/[\s,]+/).filter(Boolean);
  return [];
}

export class OidcService {
  private cfg: Config;
  private conf: Promise<oidc.Configuration> | null = null;
  private flows = new Map<string, { verifier: string; nonce: string; redirectUri: string; exp: number }>();
  private roleMap: [string, Role][];

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.roleMap = parseRoleMap(cfg.oidcRoleMap);
    if (cfg.oidcIssuer && !cfg.oidcClientId) throw new Error("TAGWERK_OIDC_CLIENT_ID is required with TAGWERK_OIDC_ISSUER");
  }

  get enabled(): boolean {
    return !!this.cfg.oidcIssuer;
  }
  get name(): string {
    return this.cfg.oidcName;
  }

  /** Discovery once, retried on the next sign-in if the provider was unreachable. */
  private configuration(): Promise<oidc.Configuration> {
    if (!this.conf) {
      const c = this.cfg;
      const auth = c.oidcClientSecret ? oidc.ClientSecretPost(c.oidcClientSecret) : oidc.None();
      this.conf = oidc
        .discovery(new URL(c.oidcIssuer!), c.oidcClientId!, c.oidcClientSecret, auth, c.oidcAllowHttp ? { execute: [oidc.allowInsecureRequests] } : undefined)
        .catch((e: unknown) => {
          this.conf = null;
          throw new AppError(502, "oidc_unavailable", `Identitätsanbieter nicht erreichbar: ${(e as Error).message}`);
        });
    }
    return this.conf;
  }

  /** Authorization URL plus the `state` the caller puts into the binding cookie. */
  async start(redirectUri: string): Promise<{ url: string; state: string }> {
    if (!this.enabled) throw new AppError(404, "oidc_disabled", "OIDC ist nicht eingerichtet");
    const conf = await this.configuration();
    const now = Date.now();
    for (const [k, f] of this.flows) if (f.exp < now) this.flows.delete(k);
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    this.flows.set(state, { verifier, nonce, redirectUri, exp: now + FLOW_TTL_MS });
    const url = oidc.buildAuthorizationUrl(conf, {
      redirect_uri: redirectUri,
      scope: this.cfg.oidcScopes,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
    });
    return { url: url.href, state };
  }

  /** Validates the callback (state from the cookie, PKCE, nonce, ID token) and returns the identity. */
  async finish(callbackUrl: URL, cookieState: string | undefined): Promise<OidcIdentity> {
    const state = callbackUrl.searchParams.get("state") ?? "";
    const flow = this.flows.get(state);
    this.flows.delete(state);
    if (!flow || flow.exp < Date.now() || !cookieState || cookieState !== state)
      throw new AppError(400, "oidc_state", "Anmeldung abgelaufen oder in einem anderen Browser begonnen");
    const err = callbackUrl.searchParams.get("error");
    if (err) throw new AppError(401, "oidc_denied", callbackUrl.searchParams.get("error_description") ?? err);
    const conf = await this.configuration();
    // the token request must name the same redirect_uri as the authorization request
    const current = new URL(flow.redirectUri);
    current.search = callbackUrl.search;
    let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
    try {
      tokens = await oidc.authorizationCodeGrant(conf, current, { pkceCodeVerifier: flow.verifier, expectedState: state, expectedNonce: flow.nonce, idTokenExpected: true });
    } catch (e) {
      throw new AppError(401, "oidc_failed", `Anmeldung beim Identitätsanbieter fehlgeschlagen: ${(e as Error).message}`);
    }
    const claims = tokens.claims() as Record<string, unknown> | undefined;
    if (!claims?.sub) throw new AppError(401, "oidc_failed", "ID-Token ohne sub");
    const groups = claimGroups(claims, this.cfg.oidcGroupsClaim);
    const role = mapRole(this.roleMap, groups);
    if (role === undefined && !this.cfg.oidcDefaultRole)
      throw new AppError(403, "oidc_no_role", "Keine Tagwerk-Rolle für dieses Konto");
    const str = (k: string) => (typeof claims[k] === "string" ? (claims[k] as string) : "");
    const email = str("email");
    return {
      sub: String(claims.sub),
      username: str("preferred_username") || email.split("@")[0] || String(claims.sub),
      displayName: str("name") || str("preferred_username") || email,
      locale: str("locale").slice(0, 2) || undefined,
      // a configured map without a match falls back to the default role
      role: role === undefined ? this.cfg.oidcDefaultRole! : role,
      groups,
    };
  }
}
