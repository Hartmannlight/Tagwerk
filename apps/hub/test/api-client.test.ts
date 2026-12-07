// spec 6 / 13.6: the generated TS client against a running hub (example 6.6 written with the client).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTagwerkClient, TagwerkError } from "../../../packages/api-client/src/index.ts";
import { startTestHub, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
let token: string;
let printerId: string;

beforeAll(async () => {
  t = await startTestHub();
  const node = t.node();
  await node.connect();
  printerId = await node.attachedPrinter();
  const k = await t.admin.post("/api-keys", { name: "client", scopes: ["print", "render", "templates:read"] });
  token = k.data.token;
});
afterAll(() => t.close());

describe("@tagwerk/api-client", () => {
  it("prints with an idempotency key, waits for the job, renders PDF, maps errors", async () => {
    const origin = t.base.replace(/\/api\/v1$/, "");
    const tw = createTagwerkClient({ baseUrl: origin, token });
    const body = { template: "qf-text", data: { text: "Client" }, printer: printerId };
    const job = await tw.print(body, { idempotencyKey: "client-1" });
    expect(job.id).toMatch(/^job_/);
    expect((await tw.print(body, { idempotencyKey: "client-1" })).id).toBe(job.id);
    const done = await tw.waitForJob(job.id, { timeoutMs: 15_000, intervalMs: 100 });
    expect(done.state).toBe("completed");

    const pdf = await tw.render({ template: "qf-text", data: { text: "PDF" }, printer: printerId }, "pdf");
    expect(Buffer.from(pdf.subarray(0, 8)).toString("latin1")).toBe("%PDF-1.4");
    const png = await tw.render({ template: "qf-text", data: { text: "PNG" }, printer: printerId });
    expect([...png.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);

    const fields = await tw.api.GET("/templates/{id}/fields", { params: { path: { id: "qf-text" } } });
    expect(fields.response.status).toBe(200);

    const err = await tw.print({ ...body, data: { text: "anders" } }, { idempotencyKey: "client-1" }).catch((e) => e);
    expect(err).toBeInstanceOf(TagwerkError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("idempotency_conflict");
    const anon = createTagwerkClient({ baseUrl: origin });
    await expect(anon.job(job.id)).rejects.toMatchObject({ status: 401 });
  });
});
