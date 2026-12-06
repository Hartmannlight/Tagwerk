import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Payloads, decodeBinaryFrame, encodeBinaryFrame, encodeMessage, parseMessage } from "../src/index.ts";

const dir = join(import.meta.dirname, "..", "fixtures");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));

describe("protocol fixtures (spec 7.4)", () => {
  it("covers every message type", () => {
    expect(files.map((f) => f.replace(".json", "")).sort()).toEqual(Object.keys(Payloads).sort());
  });
  for (const f of files) {
    it(`${f} parses and round-trips`, () => {
      const text = readFileSync(join(dir, f), "utf8");
      const r = parseMessage(text);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      const again = parseMessage(encodeMessage(r.msg.t, r.msg.id, r.msg.p as never, r.msg.re));
      expect(again).toEqual(r);
      expect(JSON.parse(text)).toEqual(JSON.parse(encodeMessage(r.msg.t, r.msg.id, r.msg.p as never, r.msg.re)));
    });
  }
  it("ignores unknown fields, rejects unknown types", () => {
    const r = parseMessage(JSON.stringify({ t: "job.started", id: "1", p: { jobId: "j", attemptId: "a", extra: 1 } }));
    expect(r.ok && r.msg.p).toEqual({ jobId: "j", attemptId: "a" });
    expect(parseMessage(JSON.stringify({ t: "nope", id: "2", p: {} }))).toMatchObject({ ok: false, code: "unknown_type", id: "2" });
    expect(parseMessage("{")).toMatchObject({ ok: false, code: "invalid_json" });
  });
  it("binary frames round-trip", () => {
    const payload = new Uint8Array([1, 2, 3, 250]);
    const frame = encodeBinaryFrame({ t: "job.page", jobId: "j", attemptId: "a", hash: "sha256:x", encoding: "deflate-raw" }, payload);
    const d = decodeBinaryFrame(frame);
    expect(d.header.jobId).toBe("j");
    expect(Array.from(d.payload)).toEqual([1, 2, 3, 250]);
  });
});
