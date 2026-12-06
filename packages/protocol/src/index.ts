// Node protocol tagwerk.node.v1 (spec 07). Zod is the source; JSON-Schema export feeds the Rust side.
import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const SUBPROTOCOL = "tagwerk.node.v1";
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Shared types (spec 7.5, 8.2, 8.3)

export const ConnectionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("usb"), vendorId: z.number().int(), productId: z.number().int(), serial: z.string().optional() }),
  z.object({ kind: z.literal("chardev"), path: z.string() }),
  z.object({ kind: z.literal("serial"), path: z.string(), baud: z.number().int().optional() }),
  z.object({ kind: z.literal("ble"), address: z.string() }),
  z.object({ kind: z.literal("tcp"), host: z.string(), port: z.number().int().min(1).max(65535) }),
  z.object({ kind: z.literal("virtual"), name: z.string() }),
]);
export type Connection = z.infer<typeof ConnectionSchema>;

export const CapabilitiesSchema = z.object({
  dpi: z.number().int(),
  printWidthDots: z.number().int().positive(),
  maxLengthDots: z.number().int().positive().optional(),
  accepts: z.array(z.enum(["raster", "zpl"])),
  mediaAlignment: z.enum(["left", "center"]),
  thermalTransfer: z.boolean(),
  cutter: z.boolean(),
  peeler: z.boolean(),
  deviceConfirmation: z.boolean(),
  statusQuery: z.boolean(),
  odometer: z.boolean(),
  battery: z.boolean(),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const ConditionCodeSchema = z.enum([
  "paper_out",
  "ribbon_out",
  "head_open",
  "paused",
  "buffer_full",
  "head_too_hot",
  "head_too_cold",
  "cover_open",
  "battery_low",
  "communication_error",
  "other",
]);

export const PrinterStatusSchema = z.object({
  state: z.enum(["ready", "printing", "paused", "attention", "offline", "unknown"]),
  conditions: z.array(z.object({ code: ConditionCodeSchema, severity: z.enum(["error", "warning"]), message: z.string().optional() })),
  batteryPercent: z.number().optional(),
  odometer: z.object({ labels: z.number().optional(), lengthMm: z.number().optional() }).optional(),
  firmware: z.string().optional(),
});
export type PrinterStatus = z.infer<typeof PrinterStatusSchema>;

export const ActionDescriptorSchema = z.object({
  id: z.string(),
  label: z.string(),
  dangerous: z.boolean().optional(),
  description: z.string().optional(),
});
export type ActionDescriptor = z.infer<typeof ActionDescriptorSchema>;

/** JSON Schema (subset, spec 8.4) describing the driver settings. */
export const SettingsSchemaSchema = z.record(z.string(), z.unknown());

export const InflightReportSchema = z.object({
  jobId: z.string(),
  attemptId: z.string(),
  printerId: z.string(),
  state: z.enum(["started", "completed", "failed", "unknown"]),
  labelsDone: z.number().int().min(0),
  bytesSent: z.number().int().min(0),
  safe: z.boolean().optional(),
  confirmation: z.enum(["transport", "device"]).optional(),
  code: z.string().optional(),
  message: z.string().optional(),
});
export type InflightReport = z.infer<typeof InflightReportSchema>;

export const AttachedPrinterSchema = z.object({
  printerId: z.string(),
  driver: z.string(),
  localId: z.string().optional(),
  connection: ConnectionSchema,
  desiredStatusIntervalSec: z.number().int().positive().optional(),
  capabilityOverrides: CapabilitiesSchema.partial().optional(),
});
export type AttachedPrinter = z.infer<typeof AttachedPrinterSchema>;

// ---------------------------------------------------------------------------------------------
// Payloads per message type

export const Payloads = {
  // session
  hello: z.object({
    protocol: z.number().int(),
    nodeVersion: z.string(),
    platform: z.object({ os: z.string(), arch: z.string(), hostname: z.string() }),
    drivers: z.array(z.object({ name: z.string(), version: z.string() })),
    inflight: z.array(InflightReportSchema),
  }),
  welcome: z.object({
    nodeId: z.string(),
    hubVersion: z.string(),
    serverTime: z.string(),
    statusIntervalSec: z.number().int().positive(),
    printers: z.array(AttachedPrinterSchema),
  }),
  error: z.object({ code: z.string(), message: z.string() }),
  ack: z.object({}),
  // devices
  discover: z.object({}),
  "printer.discovered": z.object({
    localId: z.string(),
    driver: z.string(),
    model: z.string(),
    serial: z.string().optional(),
    connection: ConnectionSchema,
    capabilities: CapabilitiesSchema,
    settingsSchema: SettingsSchemaSchema,
    actions: z.array(ActionDescriptorSchema),
  }),
  "printer.gone": z.object({ localId: z.string() }),
  "printer.attach": AttachedPrinterSchema,
  "printer.detach": z.object({ printerId: z.string() }),
  "printer.status": z.object({ printerId: z.string(), status: PrinterStatusSchema, at: z.string() }),
  "printer.capabilities": z.object({ printerId: z.string(), capabilities: CapabilitiesSchema, settingsSchema: SettingsSchemaSchema, actions: z.array(ActionDescriptorSchema) }),
  // jobs
  "job.offer": z.object({
    jobId: z.string(),
    attemptId: z.string(),
    printerId: z.string(),
    kind: z.enum(["raster", "raw"]),
    dpi: z.number().int(),
    pages: z.array(z.object({ hash: z.string(), widthDots: z.number().int(), heightDots: z.number().int() })),
    sequence: z.array(z.number().int().min(0)),
    mediaHint: z.object({ sensing: z.enum(["gap", "mark", "continuous"]), widthMm: z.number(), lengthMm: z.number().nullable() }),
    jobSettings: z.record(z.string(), z.unknown()),
  }),
  "job.accepted": z.object({ jobId: z.string(), attemptId: z.string() }),
  "job.rejected": z.object({
    jobId: z.string(),
    attemptId: z.string(),
    code: z.enum(["busy", "printer_offline", "unsupported", "invalid_payload", "not_attached"]),
    message: z.string(),
  }),
  "job.started": z.object({ jobId: z.string(), attemptId: z.string() }),
  "job.progress": z.object({ jobId: z.string(), attemptId: z.string(), labelsDone: z.number().int().min(0), confirmation: z.enum(["transport", "device"]) }),
  "job.completed": z.object({ jobId: z.string(), attemptId: z.string(), labelsDone: z.number().int().min(0), bytesSent: z.number().int().min(0), confirmation: z.enum(["transport", "device"]) }),
  "job.failed": z.object({
    jobId: z.string(),
    attemptId: z.string(),
    labelsDone: z.number().int().min(0),
    bytesSent: z.number().int().min(0),
    safe: z.boolean(),
    code: z.string(),
    message: z.string(),
  }),
  "job.cancel": z.object({ jobId: z.string(), attemptId: z.string() }),
  "job.canceled": z.object({ jobId: z.string(), attemptId: z.string() }),
  "job.cancel_rejected": z.object({ jobId: z.string(), attemptId: z.string() }),
  // settings & actions
  "settings.read": z.object({ printerId: z.string() }),
  "settings.values": z.object({ printerId: z.string(), values: z.record(z.string(), z.unknown()), at: z.string(), raw: z.string().optional() }),
  "settings.apply": z.object({ changeId: z.string(), printerId: z.string(), values: z.record(z.string(), z.unknown()), persist: z.boolean() }),
  "settings.applied": z.object({
    changeId: z.string(),
    state: z.enum(["applied", "partially_applied", "failed", "unknown"]),
    readback: z.record(z.string(), z.unknown()),
    persisted: z.enum(["not_requested", "sent_verified", "sent_unverified", "failed"]),
    mismatches: z.array(z.string()).optional(),
    error: z.string().optional(),
  }),
  "action.run": z.object({ actionId: z.string(), printerId: z.string(), action: z.string(), params: z.record(z.string(), z.unknown()).optional() }),
  "action.result": z.object({ actionId: z.string(), ok: z.boolean(), message: z.string().optional(), data: z.unknown().optional() }),
} as const;

export type MessageType = keyof typeof Payloads;
export type Payload<T extends MessageType> = z.infer<(typeof Payloads)[T]>;

export interface Envelope<T extends MessageType = MessageType> {
  t: T;
  id: string;
  re?: string;
  p: Payload<T>;
}

export const EnvelopeSchema = z.object({ t: z.string(), id: z.string(), re: z.string().optional(), p: z.unknown() });

export type ParsedMessage = { ok: true; msg: Envelope } | { ok: false; code: "unknown_type" | "invalid_payload" | "invalid_json"; message: string; id?: string; t?: string };

/** Parses a text frame. Unknown fields are ignored (Zod strips them); unknown types are reported (spec 7.4). */
export function parseMessage(text: string): ParsedMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, code: "invalid_json", message: String(e) };
  }
  const env = EnvelopeSchema.safeParse(raw);
  if (!env.success) return { ok: false, code: "invalid_payload", message: env.error.message };
  const { t, id, re } = env.data;
  const schema = (Payloads as Record<string, z.ZodType>)[t];
  if (!schema) return { ok: false, code: "unknown_type", message: `unknown message type ${t}`, id, t };
  const p = schema.safeParse(env.data.p ?? {});
  if (!p.success) return { ok: false, code: "invalid_payload", message: `${t}: ${p.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`, id, t };
  return { ok: true, msg: { t: t as MessageType, id, re, p: p.data } as Envelope };
}

export function encodeMessage<T extends MessageType>(t: T, id: string, p: Payload<T>, re?: string): string {
  return JSON.stringify(re ? { t, id, re, p } : { t, id, p });
}

// ---------------------------------------------------------------------------------------------
// Binary frames: [u32 BE header length][JSON header][payload]

export const BinaryHeaderSchema = z.object({
  t: z.enum(["job.page", "job.raw"]),
  jobId: z.string(),
  attemptId: z.string(),
  hash: z.string().optional(),
  encoding: z.enum(["deflate-raw", "identity"]),
});
export type BinaryHeader = z.infer<typeof BinaryHeaderSchema>;

export function encodeBinaryFrame(header: BinaryHeader, payload: Uint8Array): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + payload.length);
  new DataView(out.buffer).setUint32(0, h.length, false);
  out.set(h, 4);
  out.set(payload, 4 + h.length);
  return out;
}

export function decodeBinaryFrame(frame: Uint8Array): { header: BinaryHeader; payload: Uint8Array } {
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const len = dv.getUint32(0, false);
  if (len + 4 > frame.length) throw new Error("binary frame header length exceeds frame");
  const header = BinaryHeaderSchema.parse(JSON.parse(new TextDecoder().decode(frame.subarray(4, 4 + len))));
  return { header, payload: frame.subarray(4 + len) };
}

/** JSON Schemas of all payloads (consumed by crates/protocol tests and docs). */
export function protocolJsonSchemas(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(Payloads)) out[k] = z.toJSONSchema(v as z.ZodType, { target: "draft-2020-12", unrepresentable: "any" });
  return out;
}
