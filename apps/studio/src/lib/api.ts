// Thin fetch wrapper for /api/v1 (same origin, session cookie + CSRF header for state-changing requests, spec 6.1).
import type { Diagnostic, LabelDocument } from "@tagwerk/label-format";

export class ApiError extends Error {
  status: number;
  code: string;
  detail: string;
  body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.detail ?? body.title ?? `HTTP ${status}`));
    this.status = status;
    this.code = String(body.code ?? "error");
    this.detail = String(body.detail ?? body.title ?? "");
    this.body = body;
  }
}

export async function api<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const h: Record<string, string> = { Accept: "application/json", ...headers };
  if (method !== "GET" && method !== "HEAD") h["X-Tagwerk-CSRF"] = "1";
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

export const get = <T>(path: string) => api<T>("GET", path);
export const post = <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
  api<T>("POST", path, body ?? {}, headers);

// ------------------------------------------------------------------------------------------------ types (subset)

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "designer" | "operator" | "kiosk";
  locale: "de" | "en";
  defaultPrinterId: string | null;
}

export interface Me {
  kind: "user";
  user: User;
  permissions: string[];
  hubName: string;
}

export interface PrinterStatus {
  state: string;
  conditions: { code: string; severity?: string; message?: string }[];
}

export interface Printer {
  id: string;
  name: string;
  location: string | null;
  driver: string;
  model: string;
  nodeId: string | null;
  adopted: boolean;
  enabled: boolean;
  paused: boolean;
  isDefault: boolean;
  online: boolean;
  status: PrinterStatus;
  capabilities: { dpi: number; printWidthDots: number; [k: string]: unknown };
  /** as reported by the node, without admin overrides */
  detectedCapabilities?: Record<string, unknown>;
  settingsSchema: { properties?: Record<string, SettingProp> };
  observedSettings: Record<string, unknown> | null;
  actions: { id: string; label: string; dangerous?: boolean; description?: string }[];
  connection: Record<string, unknown> | null;
  nodeConflict?: string | null;
  calibrationOffsetXMm?: number;
  calibrationOffsetYMm?: number;
  outputRotation?: number;
  autoRotateDirection?: "cw" | "ccw";
  capabilityOverrides?: Record<string, unknown> | null;
  maxLabelsPerJob?: number | null;
  mismatchPolicy?: "hold" | "fit" | "fill" | "ignore";
  /** system printer share (spec 9.8) */
  ipp: {
    enabled: boolean;
    slug: string;
    access: "lan" | "basic" | "open";
    defaultPolicy: string;
    dither: string;
    uuid: string;
    uri: string | null;
  };
  loadedRoll: null | {
    id: string;
    label: string;
    remainingQuantity: number;
    initialQuantity: number;
    warnThreshold: number;
    profile: {
      id: string;
      name: string;
      widthMm: number;
      lengthMm: number | null;
      sensing: string;
      material: string;
    };
  };
}

export interface SettingProp {
  type?: string;
  enum?: unknown[];
  title?: string;
  description?: string;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  "x-enumLabels"?: string[];
  "x-scope"?: "device" | "job";
  "x-persistable"?: boolean;
  "x-unit"?: string;
  "x-group"?: string;
  "x-advanced"?: boolean;
  "x-readonly"?: boolean;
}

export interface NodeInfo {
  id: string;
  name: string;
  kind: "local" | "remote";
  online: boolean;
  platform?: string | null;
  version?: string | null;
  protocol?: number | null;
  lastSeenAt?: string | null;
  lastIp?: string | null;
  disabledAt?: string | null;
  createdAt?: string;
  printers?: number;
}

export interface MediaProfile {
  id: string;
  name: string;
  widthMm: number;
  lengthMm: number | null;
  labelsPerRoll: number | null;
  cornerRadiusMm: number | null;
  archived?: boolean;
}

export interface MediaRoll {
  id: string;
  label: string;
  profileId: string;
  status: "stock" | "loaded" | "empty";
  remainingQuantity: number;
}

export type JobState =
  | "queued"
  | "rendering"
  | "held"
  | "ready"
  | "dispatched"
  | "printing"
  | "completed"
  | "failed"
  | "unknown"
  | "canceled";

export interface Job {
  id: string;
  state: JobState;
  title: string;
  source: string;
  holdReason: string | null;
  holdDetails: Record<string, unknown> | null;
  printer: { id: string; name: string };
  templateId: string | null;
  templateVersion: number | null;
  labelCount: number;
  labelsDone: number;
  copies: number;
  createdAt: string;
  finishedAt: string | null;
  diagnostics: Diagnostic[];
  errorCode: string | null;
  errorMessage: string | null;
  reprintOf: string | null;
  hasArtifact: boolean;
  links: { self: string; labels: string | null };
  batchId?: string | null;
  batchIndex?: number | null;
}

/** label set (D-169, POST /print/batch) */
export interface Batch {
  id: string;
  title: string;
  source: string;
  createdAt: string;
  finishedAt: string | null;
  reprintOf: string | null;
  state: "active" | "held" | "completed" | "finished_with_errors";
  jobCount: number;
  labelCount: number;
  labelsDone: number;
  counts: Partial<Record<JobState, number>>;
  jobs: Job[];
}

export interface JobDetail extends Job {
  document?: LabelDocument | null;
  records?: Record<string, unknown>[];
  labels: { index: number; url: string; widthDots: number; heightDots: number }[];
}

export interface FontEntry {
  assetId: string;
  family: string;
  weight: number;
  style: "normal" | "italic";
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export const FINAL_STATES: JobState[] = ["completed", "failed", "unknown", "canceled"];

/** Idempotency key. crypto.randomUUID exists only in secure contexts; hubs are often reached via plain http on the LAN. */
export function newIdempotencyKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
