// Drizzle schema (spec 05). Only db/ knows these table definitions; modules use repositories.
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const ts = (name: string) => text(name);
const bool = (name: string) => integer(name, { mode: "boolean" });
const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();

// ---------------------------------------------------------------- identity & access
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  displayName: text("display_name").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: text("role", { enum: ["admin", "designer", "operator", "kiosk"] }).notNull(),
  locale: text("locale").notNull().default("de"),
  defaultPrinterId: text("default_printer_id"),
  disabledAt: ts("disabled_at"),
  createdAt: ts("created_at").notNull(),
  lastLoginAt: ts("last_login_at"),
  failedLogins: integer("failed_logins").notNull().default(0),
  lockedUntil: ts("locked_until"),
  /** OIDC subject (spec 12, D-174): accounts signed in through the identity provider are matched by `sub` */
  oidcSub: text("oidc_sub").unique(),
});

export const sessions = sqliteTable("sessions", {
  idHash: text("id_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: ts("created_at").notNull(),
  expiresAt: ts("expires_at").notNull(),
  lastSeenAt: ts("last_seen_at").notNull(),
  ip: text("ip"),
  userAgent: text("user_agent"),
});

export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  tokenPrefix: text("token_prefix").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  scopes: json<string[]>("scopes").notNull(),
  printerIds: json<string[] | null>("printer_ids"),
  targetIds: json<string[] | null>("target_ids"),
  confirmPrints: bool("confirm_prints").notNull().default(false),
  createdBy: text("created_by"),
  createdAt: ts("created_at").notNull(),
  lastUsedAt: ts("last_used_at"),
  expiresAt: ts("expires_at"),
  revokedAt: ts("revoked_at"),
});

export const nodes = sqliteTable("nodes", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["local", "remote"] }).notNull(),
  credentialHash: text("credential_hash").notNull(),
  platform: text("platform"),
  version: text("version"),
  protocol: integer("protocol"),
  lastSeenAt: ts("last_seen_at"),
  lastIp: text("last_ip"),
  disabledAt: ts("disabled_at"),
  createdAt: ts("created_at").notNull(),
});

export const nodePairingTokens = sqliteTable("node_pairing_tokens", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: text("created_by"),
  createdAt: ts("created_at").notNull(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  nodeId: text("node_id"),
});

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    at: ts("at").notNull(),
    actorType: text("actor_type", { enum: ["user", "api_key", "node", "system"] }).notNull(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    details: json<Record<string, unknown>>("details"),
    ip: text("ip"),
  },
  (t) => [index("audit_at").on(t.at)],
);

// ---------------------------------------------------------------- printers & media
export const printers = sqliteTable(
  "printers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    location: text("location"),
    driver: text("driver").notNull(),
    model: text("model").notNull().default(""),
    serial: text("serial"),
    identityKey: text("identity_key").notNull().unique(),
    nodeId: text("node_id"),
    nodeLocalId: text("node_local_id"),
    connection: json<Record<string, unknown>>("connection"),
    adopted: bool("adopted").notNull().default(false),
    enabled: bool("enabled").notNull().default(true),
    deleted: bool("deleted").notNull().default(false),
    paused: bool("paused").notNull().default(false),
    isDefault: bool("is_default").notNull().default(false),
    capabilities: json<Record<string, unknown>>("capabilities").notNull(),
    settingsSchema: json<Record<string, unknown>>("settings_schema").notNull(),
    actions: json<unknown[]>("actions")
      .notNull()
      .default(sql`'[]'`),
    observedSettings: json<Record<string, unknown>>("observed_settings"),
    observedSettingsAt: ts("observed_settings_at"),
    status: json<Record<string, unknown>>("status").notNull(),
    statusAt: ts("status_at"),
    calibrationOffsetXMm: real("calibration_offset_x_mm").notNull().default(0),
    calibrationOffsetYMm: real("calibration_offset_y_mm").notNull().default(0),
    outputRotation: integer("output_rotation").notNull().default(0),
    autoRotateDirection: text("auto_rotate_direction", { enum: ["cw", "ccw"] })
      .notNull()
      .default("cw"),
    maxLabelsPerJob: integer("max_labels_per_job"),
    mismatchPolicy: text("mismatch_policy", { enum: ["hold", "fit", "fill", "ignore"] })
      .notNull()
      .default("hold"),
    loadedRollId: text("loaded_roll_id"),
    ippEnabled: bool("ipp_enabled").notNull().default(false),
    ippSlug: text("ipp_slug").notNull().unique(),
    ippAccess: text("ipp_access", { enum: ["lan", "basic", "open"] })
      .notNull()
      .default("lan"),
    ippUuid: text("ipp_uuid").notNull(),
    continuousDefaultLengthMm: real("continuous_default_length_mm").notNull().default(50),
    capabilityOverrides: json<Record<string, unknown>>("capability_overrides"),
    jobSettings: json<Record<string, unknown>>("job_settings")
      .notNull()
      .default(sql`'{}'`),
    ippDefaultPolicy: text("ipp_default_policy").notNull().default("fit"),
    ippDither: text("ipp_dither").notNull().default("auto"),
    hardwareCounter: integer("hardware_counter"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("printers_node").on(t.nodeId)],
);

export const printerSettingChanges = sqliteTable("printer_setting_changes", {
  id: text("id").primaryKey(),
  printerId: text("printer_id").notNull(),
  requested: json<Record<string, unknown>>("requested").notNull(),
  persist: bool("persist").notNull(),
  state: text("state", { enum: ["pending", "applied", "partially_applied", "failed", "unknown"] }).notNull(),
  readback: json<Record<string, unknown>>("readback"),
  error: text("error"),
  createdBy: text("created_by"),
  createdAt: ts("created_at").notNull(),
  finishedAt: ts("finished_at"),
});

export const mediaProfiles = sqliteTable("media_profiles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  widthMm: real("width_mm").notNull(),
  lengthMm: real("length_mm"),
  gapMm: real("gap_mm").notNull().default(0),
  sensing: text("sensing", { enum: ["gap", "mark", "continuous"] }).notNull(),
  material: text("material", { enum: ["direct_thermal", "thermal_transfer"] }).notNull(),
  cornerRadiusMm: real("corner_radius_mm").notNull().default(0),
  color: text("color").notNull().default("#ffffff"),
  vendorSku: text("vendor_sku"),
  labelsPerRoll: integer("labels_per_roll"),
  rollLengthMm: real("roll_length_mm"),
  priceCents: integer("price_cents"),
  notes: text("notes"),
  archived: bool("archived").notNull().default(false),
});

export const mediaRolls = sqliteTable(
  "media_rolls",
  {
    id: text("id").primaryKey(),
    profileId: text("profile_id")
      .notNull()
      .references(() => mediaProfiles.id),
    label: text("label").notNull(),
    initialQuantity: real("initial_quantity").notNull(),
    remainingQuantity: real("remaining_quantity").notNull(),
    warnThreshold: real("warn_threshold").notNull().default(0),
    status: text("status", { enum: ["stock", "loaded", "empty"] }).notNull(),
    printerId: text("printer_id"),
    loadedAt: ts("loaded_at"),
    emptiedAt: ts("emptied_at"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("rolls_printer").on(t.printerId, t.status)],
);

// ---------------------------------------------------------------- content
export const templates = sqliteTable(
  "templates",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["template", "component", "quickformat"] }).notNull(),
    name: text("name").notNull(),
    description: text("description"),
    tags: json<string[]>("tags").notNull(),
    favorite: bool("favorite").notNull().default(false),
    archived: bool("archived").notNull().default(false),
    currentVersion: integer("current_version").notNull(),
    recommendedMediaProfileIds: json<string[]>("recommended_media_profile_ids").notNull(),
    thumbnailBlob: text("thumbnail_blob"),
    createdBy: text("created_by"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
    lastPrintedAt: ts("last_printed_at"),
    printCount: integer("print_count").notNull().default(0),
  },
  (t) => [index("templates_archived_favorite").on(t.archived, t.favorite)],
);

export const templateVersions = sqliteTable(
  "template_versions",
  {
    templateId: text("template_id")
      .notNull()
      .references(() => templates.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    document: json<Record<string, unknown>>("document").notNull(),
    contractHash: text("contract_hash").notNull(),
    changeNote: text("change_note"),
    createdBy: text("created_by"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.templateId, t.version] })],
);

export const drafts = sqliteTable(
  "drafts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    templateId: text("template_id"),
    baseVersion: integer("base_version"),
    document: json<Record<string, unknown>>("document").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("drafts_user_template").on(t.userId, t.templateId)],
);

export const assets = sqliteTable("assets", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["font", "image"] }).notNull(),
  mime: text("mime").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  width: integer("width"),
  height: integer("height"),
  createdBy: text("created_by"),
  createdAt: ts("created_at").notNull(),
});

export const fonts = sqliteTable("fonts", {
  assetId: text("asset_id").primaryKey(),
  family: text("family").notNull(),
  familyLower: text("family_lower").notNull(),
  weight: integer("weight").notNull(),
  style: text("style", { enum: ["normal", "italic"] }).notNull(),
  postscriptName: text("postscript_name"),
  source: text("source", { enum: ["bundled", "uploaded"] }).notNull(),
  licenseNote: text("license_note"),
});

export const counters = sqliteTable("counters", {
  name: text("name").primaryKey(),
  value: integer("value").notNull().default(0),
  step: integer("step").notNull().default(1),
  prefix: text("prefix").notNull().default(""),
  pad: integer("pad").notNull().default(0),
  updatedAt: ts("updated_at").notNull(),
});

export const targets = sqliteTable("targets", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  description: text("description"),
  mediaProfileId: text("media_profile_id"),
  printerIds: json<string[]>("printer_ids").notNull(),
  createdAt: ts("created_at").notNull(),
});

// ---------------------------------------------------------------- jobs & ledger
export const JOB_STATES = [
  "held",
  "queued",
  "rendering",
  "ready",
  "dispatched",
  "printing",
  "completed",
  "failed",
  "unknown",
  "canceled",
] as const;
export type JobState = (typeof JOB_STATES)[number];

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    createdAt: ts("created_at").notNull(),
    source: text("source", { enum: ["quick", "studio", "api", "ipp", "mcp", "reprint"] }).notNull(),
    title: text("title").notNull(),
    userId: text("user_id"),
    apiKeyId: text("api_key_id"),
    printerId: text("printer_id").notNull(),
    targetId: text("target_id"),
    templateId: text("template_id"),
    templateVersion: integer("template_version"),
    document: json<Record<string, unknown>>("document"),
    records: json<Record<string, unknown>[]>("records").notNull(),
    copies: integer("copies").notNull(),
    labelCount: integer("label_count").notNull(),
    kind: text("kind", { enum: ["document", "raster", "raw"] }).notNull(),
    sourceBlob: text("source_blob"),
    sourceMime: text("source_mime"),
    rasterOptions: json<Record<string, unknown>>("raster_options"),
    renderContext: json<Record<string, unknown>>("render_context"),
    state: text("state", { enum: JOB_STATES }).notNull(),
    holdReason: text("hold_reason"),
    holdDetails: json<Record<string, unknown>>("hold_details"),
    policyOverride: text("policy_override"),
    artifactManifest: text("artifact_manifest"),
    diagnostics: json<unknown[]>("diagnostics").notNull(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    idempotencyScope: text("idempotency_scope"),
    idempotencyKey: text("idempotency_key"),
    requestFingerprint: text("request_fingerprint"),
    reprintOf: text("reprint_of"),
    priority: integer("priority").notNull().default(0),
    mediaRollId: text("media_roll_id"),
    dispatchedAt: ts("dispatched_at"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    labelsDone: integer("labels_done").notNull().default(0),
    /** label set (D-169): jobs created together by POST /print/batch, printed in batchIndex order per printer */
    batchId: text("batch_id"),
    batchIndex: integer("batch_index"),
  },
  (t) => [
    index("jobs_state").on(t.state),
    index("jobs_batch").on(t.batchId, t.batchIndex),
    index("jobs_printer_queue").on(t.printerId, t.state, t.priority, t.createdAt),
    index("jobs_created").on(t.createdAt),
    uniqueIndex("jobs_idempotency").on(t.idempotencyScope, t.idempotencyKey),
  ],
);

/** Label sets (D-169): several jobs (different templates, sizes, printers) that belong together, e.g. one server. */
export const batches = sqliteTable(
  "batches",
  {
    id: text("id").primaryKey(),
    createdAt: ts("created_at").notNull(),
    title: text("title").notNull(),
    source: text("source", { enum: ["studio", "api", "mcp", "reprint"] }).notNull(),
    userId: text("user_id"),
    apiKeyId: text("api_key_id"),
    jobCount: integer("job_count").notNull(),
    /** set once every job of the set reached a final state (→ event batch.completed) */
    finishedAt: ts("finished_at"),
    reprintOf: text("reprint_of"),
    idempotencyScope: text("idempotency_scope"),
    idempotencyKey: text("idempotency_key"),
    requestFingerprint: text("request_fingerprint"),
  },
  (t) => [index("batches_created").on(t.createdAt), uniqueIndex("batches_idempotency").on(t.idempotencyScope, t.idempotencyKey)],
);

export const jobAttempts = sqliteTable(
  "job_attempts",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id),
    nodeId: text("node_id").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    state: text("state", {
      enum: ["offered", "started", "completed", "failed", "unknown", "canceled"],
    }).notNull(),
    labelsDone: integer("labels_done").notNull().default(0),
    bytesSent: integer("bytes_sent").notNull().default(0),
    confirmation: text("confirmation", { enum: ["transport", "device"] }),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    offeredAt: ts("offered_at").notNull(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("attempts_job").on(t.jobId)],
);

export const ledger = sqliteTable(
  "ledger",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    jobId: text("job_id").notNull(),
    labelIndex: integer("label_index").notNull(),
    at: ts("at").notNull(),
    printerId: text("printer_id").notNull(),
    mediaRollId: text("media_roll_id"),
    mediaProfileId: text("media_profile_id"),
    templateId: text("template_id"),
    templateVersion: integer("template_version"),
    source: text("source").notNull(),
    userId: text("user_id"),
    apiKeyId: text("api_key_id"),
    outcome: text("outcome", { enum: ["printed", "unknown"] }).notNull(),
    confirmation: text("confirmation", { enum: ["transport", "device", "estimated"] }).notNull(),
    lengthMm: real("length_mm"),
  },
  (t) => [
    index("ledger_at").on(t.at),
    index("ledger_printer_at").on(t.printerId, t.at),
    index("ledger_template_at").on(t.templateId, t.at),
    index("ledger_roll").on(t.mediaRollId),
    uniqueIndex("ledger_job_label").on(t.jobId, t.labelIndex),
  ],
);

export const events = sqliteTable(
  "events",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    type: text("type").notNull(),
    payload: json<Record<string, unknown>>("payload").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("events_created").on(t.createdAt)],
);

export const webhooks = sqliteTable("webhooks", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  secretEnc: text("secret_enc").notNull(),
  events: json<string[]>("events").notNull(),
  enabled: bool("enabled").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: ts("created_at").notNull(),
});

export const webhookDeliveries = sqliteTable("webhook_deliveries", {
  id: text("id").primaryKey(),
  webhookId: text("webhook_id").notNull(),
  eventSeq: integer("event_seq").notNull(),
  attempt: integer("attempt").notNull(),
  state: text("state", { enum: ["pending", "delivered", "failed"] }).notNull(),
  nextAttemptAt: ts("next_attempt_at"),
  responseStatus: integer("response_status"),
  error: text("error"),
  createdAt: ts("created_at").notNull(),
});

export const ippJobs = sqliteTable(
  "ipp_jobs",
  {
    printerId: text("printer_id").notNull(),
    ippJobId: integer("ipp_job_id").notNull(),
    jobId: text("job_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.printerId, t.ippJobId] })],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: json<unknown>("value").notNull(),
});
