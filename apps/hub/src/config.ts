// Environment configuration (spec 2.6). Secrets may be passed as <NAME>_FILE.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const bool = z.union([
  z.boolean(),
  z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1"),
]);

const ConfigSchema = z.object({
  dataDir: z.string(),
  httpPort: z.coerce.number().int().min(0).max(65535),
  ippPort: z.coerce.number().int().min(0).max(65535),
  publicUrl: z.string().url().optional(),
  tlsCert: z.string().optional(),
  tlsKey: z.string().optional(),
  trustProxy: bool,
  localNode: bool,
  localNodeBin: z.string().optional(),
  mdns: bool,
  logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]),
  aiProvider: z.enum(["anthropic", "openai-compatible", "none"]),
  aiApiKey: z.string().optional(),
  aiModel: z.string().optional(),
  aiBaseUrl: z.string().optional(),
  maxLabelsPerJob: z.coerce.number().int().positive(),
  artifactRetentionDays: z.coerce.number().int().positive(),
  metricsToken: z.string().optional(),
  /** self-hosted labelize for ZPL previews (spec 4.10, D-141); unset → no ZPL previews */
  labelizeUrl: z.string().url().optional(),
  studioDir: z.string().optional(),
  renderWorkers: z.coerce.number().int().min(1).max(16).optional(),
  /** seconds a printing job may stay without node contact before becoming `unknown` (spec 5.3: 120 s) */
  unknownTimeoutSec: z.coerce.number().int().positive(),
  /** OIDC sign-in (spec 12, D-174): unset issuer → off */
  oidcIssuer: z.string().url().optional(),
  oidcClientId: z.string().optional(),
  oidcClientSecret: z.string().optional(),
  oidcScopes: z.string(),
  oidcGroupsClaim: z.string(),
  /** "group=role,group=role" – highest role of all matching groups wins */
  oidcRoleMap: z.string().optional(),
  /** role for new accounts no group maps; unset → such accounts are refused */
  oidcDefaultRole: z.enum(["admin", "designer", "operator", "kiosk"]).optional(),
  oidcName: z.string(),
  /** plain-http issuers (tests, closed LANs) */
  oidcAllowHttp: bool,
});
export type Config = z.infer<typeof ConfigSchema>;

function env(name: string, e: NodeJS.ProcessEnv): string | undefined {
  const file = e[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim();
  return e[name];
}

export function loadConfig(e: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  return ConfigSchema.parse({
    dataDir: resolve(env("TAGWERK_DATA_DIR", e) ?? "/data"),
    httpPort: env("TAGWERK_HTTP_PORT", e) ?? 8080,
    ippPort: env("TAGWERK_IPP_PORT", e) ?? 8631,
    publicUrl: env("TAGWERK_PUBLIC_URL", e) || undefined,
    tlsCert: env("TAGWERK_TLS_CERT", e),
    tlsKey: env("TAGWERK_TLS_KEY", e),
    trustProxy: env("TAGWERK_TRUST_PROXY", e) ?? false,
    localNode: env("TAGWERK_LOCAL_NODE", e) ?? true,
    localNodeBin: env("TAGWERK_LOCAL_NODE_BIN", e) ?? "tagwerk-node",
    mdns: env("TAGWERK_MDNS", e) ?? true,
    logLevel: env("TAGWERK_LOG_LEVEL", e) ?? "info",
    aiProvider: env("TAGWERK_AI_PROVIDER", e) ?? "none",
    aiApiKey: env("TAGWERK_AI_API_KEY", e),
    aiModel: env("TAGWERK_AI_MODEL", e) ?? "claude-sonnet-5-5",
    aiBaseUrl: env("TAGWERK_AI_BASE_URL", e),
    maxLabelsPerJob: env("TAGWERK_MAX_LABELS_PER_JOB", e) ?? 50,
    artifactRetentionDays: env("TAGWERK_ARTIFACT_RETENTION_DAYS", e) ?? 365,
    metricsToken: env("TAGWERK_METRICS_TOKEN", e),
    labelizeUrl: env("TAGWERK_LABELIZE_URL", e) || undefined,
    studioDir: env("TAGWERK_STUDIO_DIR", e),
    renderWorkers: env("TAGWERK_RENDER_WORKERS", e),
    unknownTimeoutSec: env("TAGWERK_UNKNOWN_TIMEOUT_SEC", e) ?? 120,
    oidcIssuer: env("TAGWERK_OIDC_ISSUER", e) || undefined,
    oidcClientId: env("TAGWERK_OIDC_CLIENT_ID", e) || undefined,
    oidcClientSecret: env("TAGWERK_OIDC_CLIENT_SECRET", e) || undefined,
    oidcScopes: env("TAGWERK_OIDC_SCOPES", e) || "openid profile email groups",
    oidcGroupsClaim: env("TAGWERK_OIDC_GROUPS_CLAIM", e) || "groups",
    oidcRoleMap: env("TAGWERK_OIDC_ROLE_MAP", e) || undefined,
    oidcDefaultRole: env("TAGWERK_OIDC_DEFAULT_ROLE", e) || undefined,
    oidcName: env("TAGWERK_OIDC_NAME", e) || "SSO",
    oidcAllowHttp: env("TAGWERK_OIDC_ALLOW_HTTP", e) ?? false,
    ...overrides,
  });
}
