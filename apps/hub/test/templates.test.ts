import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_INVENTORY, type LabelDocument } from "@tagwerk/label-format";
import { Client, startTestHub, type TestHub } from "./helpers/harness.ts";

const fontsDir = dirname(createRequire(import.meta.url).resolve("@tagwerk/fonts-default/fonts/OFL-inter.txt"));
// 1×1 white PNG
const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAG7buVgAAAABJRU5ErkJggg==",
  "base64",
);

let t: TestHub;
let designer: Client;
let operator: Client;

async function upload(c: Client, bytes: Uint8Array, name: string, fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append("file", new Blob([bytes]), name);
  const res = await fetch(`${c.base}/assets`, {
    method: "POST",
    headers: { cookie: c.cookie, "x-tagwerk-csrf": "1" },
    body: form,
  });
  return { status: res.status, data: (await res.json()) as any };
}

async function login(role: "designer" | "operator") {
  const username = `${role}1`;
  const password = `Tagwerk-${role}-Test-2026!`;
  expect((await t.admin.post("/users", { username, password, displayName: role, role })).status).toBe(201);
  const c = t.client();
  expect((await c.post("/auth/login", { username, password })).status).toBe(200);
  return c;
}

beforeAll(async () => {
  t = await startTestHub();
  designer = await login("designer");
  operator = await login("operator");
});
afterAll(async () => {
  await t.close();
});

describe("assets & fonts (spec 4.7, 6.3)", () => {
  it("DES-03 a font upload registers the face; same bytes → same asset; HEAD reports presence", async () => {
    // a byte appended at the end keeps the font valid but makes it a new asset (not the bundled one)
    const inter = readFileSync(join(fontsDir, "Inter_700Bold.ttf"));
    const custom = new Uint8Array([...inter, 0, 0, 0, 0]);
    const r = await upload(designer, custom, "MeinInter.ttf", { licenseNote: "Testschrift" });
    expect(r.status).toBe(201);
    expect(r.data.kind).toBe("font");
    expect(r.data.font).toEqual([expect.objectContaining({ family: "Inter", weight: 700, style: "normal", source: "uploaded" })]);
    expect((await upload(designer, custom, "again.ttf")).data.assetId).toBe(r.data.assetId);
    const fonts = (await designer.get("/fonts")).data.items;
    expect(fonts.filter((f: any) => f.assetId === r.data.assetId)).toHaveLength(1);
    const head = (id: string) => fetch(`${designer.base}/assets/${id}`, { method: "HEAD", headers: { cookie: designer.cookie } });
    expect((await head(r.data.assetId)).status).toBe(200);
    expect((await head(`sha256:${"0".repeat(64)}`)).status).toBe(404);
  });

  it("DES-03 images get their pixel size; other files and WOFF are rejected; operators may not upload", async () => {
    const img = await upload(designer, PNG_1x1, "a.png");
    expect(img.status).toBe(201);
    expect(img.data.kind).toBe("image");
    expect(t.hub.assets.get(img.data.assetId)).toMatchObject({ width: 1, height: 1, mime: "image/png" });
    expect((await upload(designer, new TextEncoder().encode("hello"), "a.txt")).status).toBe(415);
    const woff = new Uint8Array(64);
    woff.set([0x77, 0x4f, 0x46, 0x32]);
    const w = await upload(designer, woff, "a.woff2");
    expect([w.status, w.data.code]).toEqual([422, "unsupported_font"]);
    expect((await upload(operator, PNG_1x1, "a.png")).status).toBe(403);
  });
});

describe("templates (spec 6.3, 10.3)", () => {
  it("TPL-02 thumbnail is rendered with sample data, cached, and invalidated by a new version", async () => {
    const c = await designer.post("/templates", { name: "Inventar", tags: ["werkstatt", "inventar"], document: EXAMPLE_INVENTORY });
    expect(c.status).toBe(201);
    const a = await designer.get("/templates/inventar/thumbnail.png");
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(a.data.subarray(1, 4)).toString()).toBe("PNG");
    const b = await designer.get("/templates/inventar/thumbnail.png");
    expect(b.headers.get("etag")).toBe(a.headers.get("etag"));
    expect(t.hub.templates.get("inventar")!.thumbnailBlob).toBeTruthy();
    const doc: LabelDocument = { ...EXAMPLE_INVENTORY, meta: { name: "Inventar v2" } };
    expect((await designer.put("/templates/inventar", { document: doc, expectedVersion: 1 })).status).toBe(200);
    expect(t.hub.templates.get("inventar")!.thumbnailBlob).toBeNull();
  });

  it("TPL-02 library filters by tag and searches description/tags", async () => {
    await designer.post("/templates", { name: "Regal", description: "Fachbeschriftung Lager", tags: ["lager"], document: EXAMPLE_INVENTORY });
    const byTag = (await designer.get("/templates?tag=werkstatt")).data.items.map((x: any) => x.id);
    expect(byTag).toEqual(["inventar"]);
    expect((await designer.get("/templates?q=Fachbeschriftung")).data.items.map((x: any) => x.id)).toEqual(["regal"]);
    expect((await designer.get("/templates?q=lager")).data.items.map((x: any) => x.id)).toContain("regal");
  });

  it("TPL-03 field contract as JSON Schema", async () => {
    const s = (await designer.get("/templates/inventar/fields?format=jsonschema")).data;
    expect(s.type).toBe("object");
    expect(s.required).toEqual(["name", "id"]);
    expect(s.properties.id.title).toBe("Inventar-Nr.");
    expect(s.properties.id.anyOf[0].pattern).toBe("^(?:^[A-Z0-9-]{3,20}$)$");
  });

  it("10.3 duplicate copies the current version under a free id", async () => {
    const d = await designer.post("/templates/inventar/duplicate", {});
    expect(d.status).toBe(201);
    expect([d.data.id, d.data.name, d.data.currentVersion]).toEqual(["inventar-kopie", "Inventar (Kopie)", 1]);
    expect((await designer.post("/templates/inventar/duplicate", {})).data.id).toBe("inventar-kopie-2");
    const v = (await designer.get("/templates/inventar-kopie")).data;
    expect(v.document.meta.name).toBe("Inventar v2");
    expect((await operator.post("/templates/inventar/duplicate", {})).status).toBe(403);
  });

  it("TPL-05 TPL-06 export embeds uploaded fonts, images and components; import recreates them on another hub", async () => {
    const font = await upload(designer, new Uint8Array([...readFileSync(join(fontsDir, "Inter_400Regular.ttf")), 1, 2, 3, 4]), "x.ttf");
    const img = await upload(designer, PNG_1x1, "logo.png");
    const component: LabelDocument = {
      format: "tagwerk.label/1",
      size: { mode: "fixed", widthMm: 20, heightMm: 10 },
      fields: [{ key: "title", label: "Titel", type: "text", required: true, sample: "X" }],
      pages: [
        {
          id: "p1",
          root: {
            id: "root",
            type: "frame",
            layout: { mode: "flow", direction: "row" },
            children: [
              { id: "logo", type: "image", source: { assetId: img.data.assetId }, flex: { basis: 8 } },
              { id: "t", type: "text", content: "{{title}}", style: { font: { family: "Inter", assetId: font.data.assetId }, sizeMm: 3 } },
            ],
          },
        },
      ],
    };
    expect((await designer.post("/templates", { id: "kopf", name: "Kopf", kind: "component", document: component })).status).toBe(201);
    const doc: LabelDocument = {
      format: "tagwerk.label/1",
      size: { mode: "fixed", widthMm: 50, heightMm: 25 },
      fields: [{ key: "name", label: "Name", type: "text", required: true, sample: "Bohrer" }],
      pages: [
        {
          id: "p1",
          root: {
            id: "root",
            type: "frame",
            layout: { mode: "flow", direction: "column" },
            children: [{ id: "k", type: "component", componentId: "kopf", version: 1, fieldMap: { title: "{{name}}" } }],
          },
        },
      ],
    };
    expect((await designer.post("/templates", { id: "mit-kopf", name: "Mit Kopf", document: doc })).status).toBe(201);
    const exp = await designer.get("/templates/export/mit-kopf");
    expect(exp.status).toBe(200);
    expect(exp.headers.get("content-disposition")).toContain("mit-kopf.tagwerk.json");
    const file = exp.data;
    expect(file.format).toBe("tagwerk.template/1");
    expect(file.components.map((c: any) => `${c.id}@${c.version}`)).toEqual(["kopf@1"]);
    // assets of the component are embedded in the template file
    expect(Object.keys(file.document.assets ?? {}).sort()).toEqual([font.data.assetId, img.data.assetId].sort());

    const other = await startTestHub();
    try {
      const imp = await other.admin.post("/templates/import", file);
      expect(imp.status).toBe(201);
      expect(imp.data.id).toBe("mit-kopf");
      expect(other.hub.assets.get(font.data.assetId)?.kind).toBe("font");
      expect(other.hub.assets.fonts().some((f) => f.assetId === font.data.assetId && f.source === "uploaded")).toBe(true);
      expect(other.hub.assets.get(img.data.assetId)?.kind).toBe("image");
      expect(other.hub.templates.get("kopf")?.kind).toBe("component");
      const stored = (await other.admin.get("/templates/mit-kopf")).data.document;
      expect(stored.assets).toBeUndefined();
      // renders on the other hub (component expanded, font + image resolved)
      const r = await other.admin.post("/render", { template: "mit-kopf", data: { name: "Bohrer" } });
      expect(r.status).toBe(200);
      expect(r.data.diagnostics.filter((d: any) => d.severity === "error"), JSON.stringify(r.data.diagnostics)).toEqual([]);
      // a second import gets a new id; the identical component is reused
      expect((await other.admin.post("/templates/import", file)).data.id).toBe("mit-kopf-2");
      expect(other.hub.templates.get("kopf")!.currentVersion).toBe(1);
      // tampered asset data is rejected
      const bad = structuredClone(file);
      bad.document.assets[img.data.assetId].dataBase64 = Buffer.from("x").toString("base64");
      expect((await other.admin.post("/templates/import", bad)).status).toBe(422);
    } finally {
      await other.close();
    }
  });
});

describe("drafts (spec 10.4, DES-05)", () => {
  it("DES-05 autosave per user and template; not visible to others; operators have none", async () => {
    const doc = { ...EXAMPLE_INVENTORY, meta: { name: "Entwurf" } };
    expect((await designer.get("/drafts/new")).status).toBe(404);
    const p = await designer.put("/drafts/new", { document: doc });
    expect(p.status).toBe(200);
    expect(p.data.templateId).toBe("new");
    // invalid documents are kept as they are (work in progress)
    expect((await designer.put("/drafts/inventar", { document: { half: true }, baseVersion: 2 })).status).toBe(200);
    expect((await designer.get("/drafts/inventar")).data).toMatchObject({ baseVersion: 2, document: { half: true } });
    expect((await designer.get("/drafts/new")).data.document.meta.name).toBe("Entwurf");
    expect((await t.admin.get("/drafts/new")).status).toBe(404);
    expect((await operator.put("/drafts/new", { document: doc })).status).toBe(403);
    expect((await designer.req("DELETE", "/drafts/new")).status).toBe(204);
    expect((await designer.get("/drafts/new")).status).toBe(404);
  });
});
