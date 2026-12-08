// Minimal OIDC provider for tests: discovery, JWKS, authorize (answers at once for the configured user), token
// endpoint that really checks PKCE (S256) and signs an RS256 ID token with the nonce.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";

export interface FakeUser {
  sub: string;
  preferred_username?: string;
  name?: string;
  email?: string;
  groups?: string[];
}

export class FakeOidc {
  issuer = "";
  clientId = "tagwerk-test";
  /** who "signs in" at the next authorize request */
  user: FakeUser = { sub: "u1" };
  private server: Server | null = null;
  private key!: CryptoKey;
  private jwk!: Record<string, unknown>;
  private codes = new Map<string, { challenge: string; nonce: string; redirectUri: string; user: FakeUser }>();

  async start(): Promise<this> {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    this.key = privateKey;
    this.jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => void this.handle(req.method!, new URL(req.url!, this.issuer), body, res));
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.issuer = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }

  close() {
    this.server?.close();
  }

  private json(res: import("node:http").ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
  }

  private async handle(method: string, url: URL, body: string, res: import("node:http").ServerResponse) {
    if (url.pathname === "/.well-known/openid-configuration")
      return this.json(res, 200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
    if (url.pathname === "/jwks") return this.json(res, 200, { keys: [this.jwk] });
    if (url.pathname === "/authorize") {
      const p = url.searchParams;
      if (p.get("client_id") !== this.clientId || p.get("code_challenge_method") !== "S256" || !p.get("scope")?.split(" ").includes("openid"))
        return this.json(res, 400, { error: "invalid_request" });
      const code = randomUUID();
      this.codes.set(code, { challenge: p.get("code_challenge")!, nonce: p.get("nonce")!, redirectUri: p.get("redirect_uri")!, user: this.user });
      const to = new URL(p.get("redirect_uri")!);
      to.searchParams.set("code", code);
      to.searchParams.set("state", p.get("state")!);
      res.writeHead(302, { location: to.href }).end();
      return;
    }
    if (url.pathname === "/token" && method === "POST") {
      const p = new URLSearchParams(body);
      const c = this.codes.get(p.get("code") ?? "");
      this.codes.delete(p.get("code") ?? "");
      const challenge = createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url");
      if (!c || c.challenge !== challenge || c.redirectUri !== p.get("redirect_uri") || p.get("client_id") !== this.clientId)
        return this.json(res, 400, { error: "invalid_grant" });
      const idToken = await new SignJWT({ ...c.user, nonce: c.nonce })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(this.issuer)
        .setAudience(this.clientId)
        .setSubject(c.user.sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(this.key);
      return this.json(res, 200, { access_token: randomUUID(), token_type: "Bearer", expires_in: 300, id_token: idToken });
    }
    this.json(res, 404, { error: "not_found" });
  }
}
