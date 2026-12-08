// MCP server (spec 11.1, AI-01): Streamable HTTP at /mcp, stateless (one MCP server per request), API keys only.
// The tools call the hub's own REST API in-process with the caller's key (`app.inject`), so scopes, printer and
// target restrictions, holds and audit behave exactly as for any other API client (D-175). Only `print` goes to the
// job service directly, to mark its jobs with source "mcp".
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { labelDocumentJsonSchema } from "@tagwerk/label-format";
import type { Hub } from "../../hub.ts";
import { AppError, problemBody } from "../../lib/errors.ts";
import { HUB_VERSION } from "../nodes/gateway.ts";
import { PrintBodySchema } from "../jobs/schemas.ts";
import type { Perm, Principal } from "../auth/service.ts";
import { authenticate } from "../../http/guard.ts";

const GUIDE_FILE = join(dirname(fileURLToPath(import.meta.resolve("@tagwerk/label-format"))), "..", "guide", "label-format.md");
let guideCache: string | null = null;
export function labelFormatGuide(): string {
  return (guideCache ??= readFileSync(GUIDE_FILE, "utf8"));
}

type Json = Record<string, any>;

function text(value: unknown): CallToolResult["content"][number] {
  return { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 1) };
}
function fail(e: unknown): CallToolResult {
  const p = e instanceof AppError ? problemBody(e) : { code: "internal", detail: (e as Error).message };
  return { isError: true, content: [text(p)] };
}

function buildServer(app: FastifyInstance, hub: Hub, req: FastifyRequest, principal: Principal): McpServer {
  const server = new McpServer({ name: "tagwerk", version: HUB_VERSION }, { instructions: "Tagwerk label printing hub. Read get_label_format_guide before writing documents; check every design with render_preview." });

  /** in-process REST call with the caller's credentials; problem responses become AppErrors */
  async function rest(method: "GET" | "POST" | "PUT", url: string, payload?: unknown): Promise<Json> {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: req.headers.authorization!, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
      payload: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const body = res.body ? (JSON.parse(res.body) as Json) : {};
    if (res.statusCode >= 400)
      throw new AppError(res.statusCode, body.code ?? "error", body.detail ?? body.title ?? "Fehler", { extensions: Object.fromEntries(Object.entries(body).filter(([k]) => !["type", "title", "status", "code", "detail"].includes(k))) });
    return body;
  }
  const need = (perm: Perm) => {
    if (!principal.perms.has(perm)) throw new AppError(403, "forbidden", `Scope ${perm} fehlt`);
  };
  /** wraps a handler: scope check, errors as tool errors (the model can read and fix them) */
  const tool =
    <A,>(perm: Perm | null, fn: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        if (perm) need(perm);
        return await fn(args);
      } catch (e) {
        return fail(e);
      }
    };

  const compactFields = (fields: Json[] = []): Json[] =>
    fields.map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required, ...(f.options ? { options: f.options.map((o: Json) => o.value) } : {}), ...(f.itemFields ? { itemFields: compactFields(f.itemFields) } : {}) }));
  const printerInfo = (p: Json) => ({
    id: p.id,
    name: p.name,
    driver: p.driver,
    online: p.online,
    state: p.status?.state,
    dpi: p.capabilities?.dpi ?? null,
    media: p.loadedRoll ? { profile: p.loadedRoll.profile.name, widthMm: p.loadedRoll.profile.widthMm, lengthMm: p.loadedRoll.profile.lengthMm } : null,
    isDefault: p.isDefault,
  });
  const fits = (doc: Json | undefined, p: Json) => {
    const m = p.loadedRoll?.profile;
    if (!doc || !m) return false;
    if (doc.size?.mode !== "fixed") return true;
    const { widthMm: w, heightMm: h } = doc.size;
    const ok = (a: number, b: number) => a <= m.widthMm + 0.5 && (m.lengthMm === null || Math.abs(b - m.lengthMm) <= 1);
    return ok(w, h) || ok(h, w);
  };

  server.registerTool(
    "list_printers",
    { title: "Drucker auflisten", description: "Printers with status, loaded media (mm), dpi, online.", inputSchema: {} },
    tool("render", async () => ({ content: [text((await rest("GET", "/printers")).items.map(printerInfo))] })),
  );

  server.registerTool(
    "list_templates",
    {
      title: "Vorlagen auflisten",
      description: "Templates (and built-in quick formats) with compact fields and size. fitsPrinter keeps those that fit the printer's loaded media.",
      inputSchema: { query: z.string().max(200).optional(), tag: z.string().max(50).optional(), fitsPrinter: z.string().optional() },
    },
    tool("templates:read", async ({ query, tag, fitsPrinter }: { query?: string; tag?: string; fitsPrinter?: string }) => {
      const qs = new URLSearchParams({ withDocument: "true", ...(query ? { q: query } : {}), ...(tag ? { tag } : {}) });
      let items = (await rest("GET", `/templates?${qs}`)).items as Json[];
      if (fitsPrinter) {
        const p = await rest("GET", `/printers/${encodeURIComponent(fitsPrinter)}`);
        items = items.filter((t) => fits(t.document, p));
      }
      return {
        content: [
          text(
            items.map((t) => ({
              id: t.id,
              name: t.name,
              kind: t.kind,
              description: t.description,
              tags: t.tags,
              version: t.currentVersion,
              size: t.document?.size,
              fields: compactFields(t.document?.fields),
            })),
          ),
        ],
      };
    }),
  );

  server.registerTool(
    "get_template",
    { title: "Vorlage lesen", description: "Template metadata, document and fields; optionally a given version.", inputSchema: { id: z.string(), version: z.number().int().positive().optional() } },
    tool("templates:read", async ({ id, version }: { id: string; version?: number }) => {
      const t = await rest("GET", `/templates/${encodeURIComponent(id)}`);
      if (version && version !== t.version) {
        const v = await rest("GET", `/templates/${encodeURIComponent(id)}/versions/${version}`);
        return { content: [text({ ...t, version, document: v.document, contractHash: v.contractHash })] };
      }
      return { content: [text(t)] };
    }),
  );

  server.registerTool(
    "get_label_format_guide",
    { title: "Format-Leitfaden", description: "Compact reference of the label document format with six complete examples (Markdown).", inputSchema: {} },
    tool(null, async () => ({ content: [text(labelFormatGuide())] })),
  );

  server.registerTool(
    "validate_document",
    { title: "Dokument prüfen", description: "Validates a label document (and optional data) and returns diagnostics.", inputSchema: { document: z.record(z.string(), z.unknown()), data: z.record(z.string(), z.unknown()).optional() } },
    tool("render", async ({ document, data }: { document: Json; data?: Json }) => {
      const r = await rest("POST", "/validate", { document, data });
      const errors = (r.diagnostics as Json[]).filter((d) => d.severity === "error").length;
      return { content: [text({ valid: errors === 0, diagnostics: r.diagnostics })] };
    }),
  );

  server.registerTool(
    "render_preview",
    {
      title: "Vorschau rendern",
      description:
        "Renders the first label as a PNG image (what the printer will print, 1 bit) plus diagnostics and the resolved size. Give template or document; size from printer, or widthMm/heightMm (+dpi) for a document.",
      inputSchema: {
        template: z.string().optional(),
        document: z.record(z.string(), z.unknown()).optional(),
        data: z.record(z.string(), z.unknown()).optional(),
        printer: z.string().optional(),
        widthMm: z.number().positive().max(300).optional(),
        heightMm: z.number().positive().max(1000).optional(),
        dpi: z.number().int().min(100).max(600).optional(),
        mode: z.enum(["gray", "mono"]).optional(),
      },
    },
    tool("render", async (a: { template?: string; document?: Json; data?: Json; printer?: string; widthMm?: number; heightMm?: number; dpi?: number; mode?: string }) => {
      if (!!a.template === !!a.document) throw new AppError(400, "validation_failed", "genau eins von template/document angeben");
      let body: Json = { data: a.data, printer: a.printer, dpi: a.dpi ?? (a.printer ? undefined : 203) };
      if (a.widthMm && a.heightMm && !a.printer) {
        // explicit size: render the document (or the template's document) at exactly that size
        const doc = a.document ?? (await rest("GET", `/templates/${encodeURIComponent(a.template!)}`)).document;
        body = { ...body, document: { ...doc, size: { mode: "fixed", widthMm: a.widthMm, heightMm: a.heightMm } } };
      } else body = { ...body, ...(a.template ? { template: a.template } : { document: a.document }) };
      const r = await rest("POST", "/render", body);
      const first = (r.labels as Json[])[0];
      return {
        content: [
          ...(first ? [{ type: "image" as const, data: first.png as string, mimeType: "image/png" }] : []),
          text({ labels: r.labels.length, widthDots: first?.widthDots, heightDots: first?.heightDots, dpi: r.dpi, resolvedSize: r.resolvedSize, diagnostics: r.diagnostics }),
        ],
      };
    }),
  );

  server.registerTool(
    "create_template",
    { title: "Vorlage anlegen", description: "Saves a new template; returns id and version.", inputSchema: { name: z.string().min(1).max(200), document: z.record(z.string(), z.unknown()), description: z.string().max(2000).optional(), tags: z.array(z.string().max(50)).max(50).optional() } },
    tool("templates:write", async (a: { name: string; document: Json; description?: string; tags?: string[] }) => {
      const t = await rest("POST", "/templates", a);
      return { content: [text({ id: t.id, version: t.currentVersion })] };
    }),
  );

  server.registerTool(
    "update_template",
    {
      title: "Vorlage ändern",
      description: "Saves a new version. expectedVersion must be the current version (from get_template). contractChanged tells whether fields changed incompatibly for API clients.",
      inputSchema: { id: z.string(), document: z.record(z.string(), z.unknown()), expectedVersion: z.number().int().positive(), changeNote: z.string().min(1).max(500) },
    },
    tool("templates:write", async (a: { id: string; document: Json; expectedVersion: number; changeNote: string }) => {
      const r = await rest("PUT", `/templates/${encodeURIComponent(a.id)}`, { document: a.document, expectedVersion: a.expectedVersion, changeNote: a.changeNote });
      return { content: [text({ version: r.version, contractChanged: r.contractChanged, affectedClients: r.affectedClients })] };
    }),
  );

  server.registerTool(
    "print",
    {
      title: "Drucken",
      description: "Creates a print job like POST /api/v1/print (template or document, data or records, printer or target, copies). Jobs of keys with print confirmation wait in the studio until a person releases them.",
      inputSchema: PrintBodySchema,
    },
    tool("print", async (body: z.infer<typeof PrintBodySchema>) => {
      const { source: _s, dryRun: _d, ...b } = body;
      const { job } = hub.jobs.create(b, principal, { source: "mcp" });
      // holds (confirmation, media mismatch) are decided after rendering: wait briefly so the answer can say so
      let dto = hub.jobs.dto(job) as Json;
      for (const t0 = Date.now(); ["queued", "rendering"].includes(dto.state) && Date.now() - t0 < 10_000; ) {
        await new Promise((r) => setTimeout(r, 100));
        dto = await rest("GET", `/jobs/${job.id}`);
      }
      const held = dto.state === "held";
      return {
        content: [
          text({ id: dto.id, state: dto.state, holdReason: dto.holdReason ?? null, labelCount: dto.labelCount, printerId: dto.printerId }),
          ...(held && dto.holdReason === "needs_confirmation"
            ? [text("The job is waiting for confirmation: a person must release it in the Tagwerk studio (Jobs) before it prints. Tell the user.")]
            : held
              ? [text(`The job is held (${dto.holdReason}); see get_job for details.`)]
              : []),
        ],
      };
    }),
  );

  server.registerTool(
    "get_job",
    { title: "Auftrag lesen", description: "Job state, hold reason, error and progress.", inputSchema: { id: z.string() } },
    tool("print", async ({ id }: { id: string }) => {
      const j = await rest("GET", `/jobs/${encodeURIComponent(id)}`);
      const { document: _d, records: _r, labels: _l, ...rest_ } = j;
      return { content: [text(rest_)] };
    }),
  );

  server.registerTool(
    "list_media_profiles",
    { title: "Medienprofile", description: "Known label media (width, length, gap/continuous, material).", inputSchema: {} },
    tool("render", async () => ({ content: [text((await rest("GET", "/media-profiles")).items.filter((m: Json) => !m.archived))] })),
  );

  server.registerResource(
    "label-format-guide",
    "tagwerk://guide/label-format",
    { title: "Label format guide", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: labelFormatGuide() }] }),
  );
  server.registerResource(
    "label-document-schema",
    "tagwerk://schema/label-document",
    { title: "Label document JSON Schema", mimeType: "application/schema+json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/schema+json", text: JSON.stringify(labelDocumentJsonSchema()) }] }),
  );
  return server;
}

export function mcpRoutes(app: FastifyInstance, hub: Hub) {
  const handler = async (req: FastifyRequest, reply: import("fastify").FastifyReply) => {
    authenticate(hub, req, false);
    if (req.principal?.kind !== "api_key")
      throw new AppError(401, "unauthorized", "MCP braucht einen API-Schlüssel (Authorization: Bearer tw_…)", { headers: { "WWW-Authenticate": 'Bearer realm="tagwerk"' } });
    const server = buildServer(app, hub, req, req.principal);
    // stateless: no session ids, JSON responses (no long-lived SSE streams to keep open)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  app.post("/mcp", { bodyLimit: 4 * 1024 * 1024 }, handler);
  app.get("/mcp", handler);
  app.delete("/mcp", handler);
}
