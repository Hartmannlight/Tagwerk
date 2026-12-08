// MCP server (spec 11.1, AI-01; tool tests without a model, spec 11.5) and the format guide (spec 11.4).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { labelFormatGuide } from "../src/modules/mcp/server.ts";
import type { FakeNode } from "./helpers/fake-node.ts";
import { startTestHub, type TestHub } from "./helpers/harness.ts";

let t: TestHub;
let node: FakeNode;
let printerId: string;
let origin: string;

async function key(scopes: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const r = await t.admin.post("/api-keys", { name: `mcp-${scopes.join("+")}-${Math.random().toString(36).slice(2, 6)}`, scopes, ...extra });
  expect(r.status).toBe(201);
  return r.data.token;
}
async function connect(token: string) {
  const c = new McpClient({ name: "tagwerk-test", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
type Content = { type: string; text?: string; data?: string; mimeType?: string }[];
const json = (r: any) => JSON.parse((r.content as Content)[0]!.text!);

beforeAll(async () => {
  t = await startTestHub();
  node = t.node();
  await node.connect();
  printerId = await node.attachedPrinter();
  origin = t.base.replace(/\/api\/v1$/, "");
});
afterAll(async () => {
  await t.close();
});

describe("MCP server (AI-01)", () => {
  it("AI-01 needs an API key", async () => {
    const r = await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(r.status).toBe(401);
  });

  it("AI-01 lists the tools of spec 11.1 and the two resources", async () => {
    const c = await connect(await key(["render"]));
    const names = (await c.listTools()).tools.map((x) => x.name).sort();
    expect(names).toEqual(
      ["create_template", "get_job", "get_label_format_guide", "get_template", "list_media_profiles", "list_printers", "list_templates", "print", "render_preview", "update_template", "validate_document"].sort(),
    );
    const res = (await c.listResources()).resources.map((r) => r.uri).sort();
    expect(res).toEqual(["tagwerk://guide/label-format", "tagwerk://schema/label-document"]);
    const schema = await c.readResource({ uri: "tagwerk://schema/label-document" });
    expect(JSON.parse((schema.contents[0] as { text: string }).text).type).toBe("object");
    await c.close();
  });

  it("AI-01 list → create → render (image) → update → print (held for confirmation) → get_job", async () => {
    const c = await connect(await key(["render", "templates:read", "templates:write", "print"], { confirmPrints: true }));
    const printers = json(await c.callTool({ name: "list_printers", arguments: {} }));
    expect(printers.find((p: any) => p.id === printerId)).toMatchObject({ online: true });

    const doc = {
      format: "tagwerk.label/1",
      size: { mode: "flexible", designWidthMm: 50, designHeightMm: 25 },
      fields: [{ key: "name", label: "Name", type: "text", required: true, sample: "Zimt" }],
      pages: [{ id: "p1", root: { id: "root", type: "frame", padding: 1.5, layout: { mode: "flow", direction: "column" }, children: [{ id: "t", type: "text", content: "{{name}}", flex: { grow: 1 } }] } }],
    };
    const bad = json(await c.callTool({ name: "validate_document", arguments: { document: { ...doc, pages: [] } } }));
    expect(bad.valid).toBe(false);
    expect(json(await c.callTool({ name: "validate_document", arguments: { document: doc, data: { name: "Zimt" } } })).valid).toBe(true);

    const created = json(await c.callTool({ name: "create_template", arguments: { name: "Gewürz MCP", document: doc, tags: ["küche"] } }));
    expect(created).toEqual({ id: "gewuerz-mcp", version: 1 });
    const listed = json(await c.callTool({ name: "list_templates", arguments: { tag: "küche", fitsPrinter: printerId } }));
    expect(listed).toEqual([expect.objectContaining({ id: "gewuerz-mcp", fields: [{ key: "name", label: "Name", type: "text", required: true }] })]);

    const preview = await c.callTool({ name: "render_preview", arguments: { template: "gewuerz-mcp", data: { name: "Zimt" }, printer: printerId } });
    const [img, info] = preview.content as Content;
    expect(img).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(img!.data!, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(JSON.parse(info!.text!).labels).toBe(1);
    const sized = await c.callTool({ name: "render_preview", arguments: { document: doc, data: { name: "x" }, widthMm: 40, heightMm: 12, dpi: 203 } });
    expect(JSON.parse((sized.content as Content)[1]!.text!).widthDots).toBe(320);

    const up = json(
      await c.callTool({
        name: "update_template",
        arguments: { id: "gewuerz-mcp", expectedVersion: 1, changeNote: "Datum", document: { ...doc, fields: [...doc.fields, { key: "date", label: "Datum", type: "date", required: true, sample: "2026-01-01" }] } },
      }),
    );
    expect(up).toMatchObject({ version: 2, contractChanged: true });
    const stale = await c.callTool({ name: "update_template", arguments: { id: "gewuerz-mcp", expectedVersion: 1, changeNote: "x", document: doc } });
    expect(stale.isError).toBe(true);
    expect(json(stale).code).toBe("version_conflict");

    const printed = await c.callTool({ name: "print", arguments: { template: "gewuerz-mcp", data: { name: "Zimt", date: "2026-12-08" }, printer: printerId } });
    const job = json(printed);
    expect(job).toMatchObject({ state: "held", holdReason: "needs_confirmation", labelCount: 1 });
    expect((printed.content as Content)[1]!.text).toMatch(/confirmation/);
    const got = json(await c.callTool({ name: "get_job", arguments: { id: job.id } }));
    expect(got).toMatchObject({ id: job.id, source: "mcp", state: "held" });
    expect(got.document).toBeUndefined();

    // invalid data comes back as a tool error the model can read
    const invalid = await c.callTool({ name: "print", arguments: { template: "gewuerz-mcp", data: {}, printer: printerId } });
    expect(invalid.isError).toBe(true);
    expect(json(invalid).code).toBe("validation_failed");
    await c.close();
  });

  it("AI-01 tools check the key's scopes", async () => {
    const c = await connect(await key(["render"]));
    const r = await c.callTool({ name: "create_template", arguments: { name: "x", document: {} } });
    expect(r.isError).toBe(true);
    expect(json(r).code).toBe("forbidden");
    expect((await c.callTool({ name: "print", arguments: { template: "qf-text", data: { text: "x" } } })).isError).toBe(true);
    await c.close();
  });
});

describe("format guide (spec 11.4)", () => {
  const examples = [...labelFormatGuide().matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]!));

  it("11.4 the guide has six complete examples and stays compact", () => {
    expect(examples).toHaveLength(6);
    // ≤ 6 000 tokens; ~3.5 characters per token for this mix of prose and JSON
    expect(labelFormatGuide().length).toBeLessThan(21_000);
  });

  it("11.4 every example validates without errors and renders with its sample data", async () => {
    const c = await connect(await key(["render"]));
    for (const doc of examples) {
      const sample = Object.fromEntries(doc.fields.map((f: any) => [f.key, f.sample]));
      const v = json(await c.callTool({ name: "validate_document", arguments: { document: doc, data: sample } }));
      expect(v.diagnostics.filter((d: any) => d.severity === "error"), doc.meta.name).toEqual([]);
      const size = doc.size.mode === "fixed" ? { widthMm: doc.size.widthMm, heightMm: doc.size.heightMm } : { widthMm: doc.size.designWidthMm, heightMm: doc.size.designHeightMm };
      const r = await c.callTool({ name: "render_preview", arguments: { document: doc, data: sample, ...size } });
      expect(r.isError, `${doc.meta.name}: ${JSON.stringify(r.content).slice(0, 300)}`).toBeFalsy();
      const info = JSON.parse((r.content as Content)[1]!.text!);
      expect(info.diagnostics.filter((d: any) => d.severity === "error"), doc.meta.name).toEqual([]);
    }
    await c.close();
  });
});
