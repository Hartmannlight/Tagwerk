// Generates packages/protocol/fixtures/*.json – shared by TS and Rust tests (spec 7.4).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MessageType, Payload } from "../src/index.ts";

const caps: Payload<"printer.capabilities">["capabilities"] = { dpi: 203, printWidthDots: 832, accepts: ["raster", "zpl"], mediaAlignment: "left", thermalTransfer: true, cutter: false, peeler: false, deviceConfirmation: false, statusQuery: true, odometer: false, battery: false };
const status: Payload<"printer.status">["status"] = { state: "attention", conditions: [{ code: "paper_out", severity: "error", message: "Papier leer" }], firmware: "V1.0" };
const F: { [K in MessageType]?: Payload<K> } = {
  hello: { protocol: 1, nodeVersion: "0.1.0", platform: { os: "linux", arch: "aarch64", hostname: "pi-werkstatt" }, drivers: [{ name: "virtual", version: "0.1.0" }], inflight: [{ jobId: "job_01", attemptId: "att_01", printerId: "prn_01", state: "completed", labelsDone: 3, bytesSent: 1200, confirmation: "transport" }] },
  welcome: { nodeId: "nod_01", hubVersion: "0.1.0", serverTime: "2026-12-05T10:00:00.000Z", statusIntervalSec: 30, printers: [{ printerId: "prn_01", driver: "virtual", localId: "virtual:test", connection: { kind: "virtual", name: "test" } }, { printerId: "prn_02", driver: "zebra-zpl", connection: { kind: "tcp", host: "192.168.1.50", port: 9100 }, capabilityOverrides: { cutter: true } }] },
  error: { code: "unknown_type", message: "unknown message type foo" },
  ack: {},
  discover: {},
  "printer.discovered": { localId: "virtual:test", driver: "virtual", model: "Virtual 203", serial: "VIRT-0001", connection: { kind: "virtual", name: "test" }, capabilities: caps, settingsSchema: { type: "object", properties: { behavior: { type: "string", enum: ["ok", "slow"], "x-scope": "device" } } }, actions: [{ id: "test_pattern", label: "Testmuster" }] },
  "printer.gone": { localId: "usb:0a5f:00d3:XYZ" },
  "printer.attach": { printerId: "prn_01", driver: "virtual", localId: "virtual:test", connection: { kind: "virtual", name: "test" } },
  "printer.detach": { printerId: "prn_01" },
  "printer.status": { printerId: "prn_01", status, at: "2026-12-05T10:00:01.000Z" },
  "printer.capabilities": { printerId: "prn_01", capabilities: caps, settingsSchema: {}, actions: [] },
  "job.offer": { jobId: "job_01", attemptId: "att_01", printerId: "prn_01", kind: "raster", dpi: 203, pages: [{ hash: "sha256:" + "ab".repeat(32), widthDots: 400, heightDots: 200 }], sequence: [0, 0, 0], mediaHint: { sensing: "gap", widthMm: 50, lengthMm: 25 }, jobSettings: { density: 3 } },
  "job.accepted": { jobId: "job_01", attemptId: "att_01" },
  "job.rejected": { jobId: "job_01", attemptId: "att_01", code: "busy", message: "printer busy" },
  "job.started": { jobId: "job_01", attemptId: "att_01" },
  "job.progress": { jobId: "job_01", attemptId: "att_01", labelsDone: 2, confirmation: "transport" },
  "job.completed": { jobId: "job_01", attemptId: "att_01", labelsDone: 3, bytesSent: 1200, confirmation: "device" },
  "job.failed": { jobId: "job_01", attemptId: "att_01", labelsDone: 1, bytesSent: 500, safe: false, code: "disconnected", message: "connection lost" },
  "job.cancel": { jobId: "job_01", attemptId: "att_01" },
  "job.canceled": { jobId: "job_01", attemptId: "att_01" },
  "job.cancel_rejected": { jobId: "job_01", attemptId: "att_01" },
  "settings.read": { printerId: "prn_01" },
  "settings.values": { printerId: "prn_01", values: { darkness: 15 }, at: "2026-12-05T10:00:02.000Z" },
  "settings.apply": { changeId: "chg_01", printerId: "prn_01", values: { darkness: 20 }, persist: true },
  "settings.applied": { changeId: "chg_01", state: "applied", readback: { darkness: 20 }, persisted: "sent_verified" },
  "action.run": { actionId: "act_01", printerId: "prn_01", action: "test_pattern" },
  "action.result": { actionId: "act_01", ok: true, message: "done" },
};
let i = 0;
for (const [t, p] of Object.entries(F)) {
  const env = { t, id: `m${++i}`, ...(t === "ack" || t.endsWith("result") || t === "settings.values" || t === "welcome" ? { re: "m0" } : {}), p };
  writeFileSync(join(import.meta.dirname, "..", "fixtures", `${t}.json`), JSON.stringify(env, null, 2) + "\n");
}
console.log(`wrote ${i} fixtures`);
