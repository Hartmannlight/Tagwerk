// ZPL previews via self-hosted labelize (spec 4.10, 6 `/render/zpl`, D-141).
// A fake labelize records the requests; with TAGWERK_TEST_LABELIZE_URL the same checks also run against a real instance.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dpmmFor, splitZplFormats, ZplPreview } from "../src/modules/render/zpl-preview.ts";
import { startTestHub, type TestHub } from "./helpers/harness.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQAAAAA3bvkkAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
  "base64",
);
const ZPL = "^XA^FO20,20^GB360,200,4^FS^XZ\r\n^XA^FO10,10^A0N,30,30^FDzwei^FS^XZ";

interface Seen {
  url: string;
  type: string | undefined;
  body: string;
}

function fakeLabelize(): Promise<{ server: Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const read = (req: IncomingMessage) =>
    new Promise<string>((res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => res(b));
    });
  const server = createServer(async (req, res) => {
    const body = await read(req);
    seen.push({ url: req.url ?? "", type: req.headers["content-type"], body });
    if (body.includes("KAPUTT")) {
      res.writeHead(400, { "content-type": "text/plain" }).end("No labels found");
      return;
    }
    res.writeHead(200, { "content-type": "image/png" }).end(PNG);
  });
  return new Promise((r) =>
    server.listen(0, "127.0.0.1", () => {
      const a = server.address() as { port: number };
      r({ server, url: `http://127.0.0.1:${a.port}`, seen });
    }),
  );
}

describe("ZPL splitting", () => {
  it("INT-07 splits a ZPL stream at ^XZ and maps dpi to labelize dpmm", () => {
    expect(splitZplFormats(ZPL)).toHaveLength(2);
    expect(splitZplFormats("~JA garbage")).toEqual([]);
    expect([152, 203, 300, 600].map(dpmmFor)).toEqual([6, 8, 12, 24]);
  });
});

// one hub for all cases (each hub starts render workers); the preview client is swapped per case
describe("ZPL preview via labelize", () => {
  let t: TestHub;
  let fake: Awaited<ReturnType<typeof fakeLabelize>>;
  beforeAll(async () => {
    fake = await fakeLabelize();
    t = await startTestHub({ labelizeUrl: fake.url + "/" });
  });
  afterAll(async () => {
    await t.close();
    fake.server.close();
  });
  /** runs `fn` with the hub configured for another labelize URL (or none) */
  async function withUrl(url: string | undefined, fn: () => Promise<void>) {
    const before = t.hub.zplPreview;
    t.hub.zplPreview = new ZplPreview(url);
    try {
      await fn();
    } finally {
      t.hub.zplPreview = before;
    }
  }

  it("INT-07 without TAGWERK_LABELIZE_URL: 503 zpl_preview_unavailable, settings report zplPreview=false", () =>
    withUrl(undefined, async () => {
      const r = await t.admin.post("/render/zpl", { zpl: ZPL });
      expect(r.status).toBe(503);
      expect(r.data.code).toBe("zpl_preview_unavailable");
      expect((await t.admin.get("/settings")).data.zplPreview).toBe(false);
    }));

  it("INT-07 one PNG per label; size and dpmm from the request; content type application/zpl", async () => {
    fake.seen.length = 0;
    const r = await t.admin.post("/render/zpl", { zpl: ZPL, widthMm: 57, heightMm: 32, dpi: 300 });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.labels).toHaveLength(2);
    expect(Buffer.from(r.data.labels[0].png, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(r.data.truncated).toBe(false);
    expect(fake.seen).toHaveLength(2);
    for (const s of fake.seen) {
      const u = new URL(s.url, "http://x");
      expect(u.pathname).toBe("/convert");
      expect(Object.fromEntries(u.searchParams)).toMatchObject({ width: "57", height: "32", dpmm: "12" });
      expect(s.type).toBe("application/zpl");
      expect(s.body).toMatch(/^\^XA[\s\S]*\^XZ$/);
    }
    expect((await t.admin.get("/settings")).data.zplPreview).toBe(true);
  });

  it("INT-07 without size the loaded roll and dpi of the printer are used", async () => {
    const node = t.node();
    await node.connect();
    const id = await node.attachedPrinter();
    const p = (await t.admin.get(`/printers/${id}`)).data;
    expect(p.loadedRoll).not.toBeNull();
    fake.seen.length = 0;
    const r = await t.admin.post("/render/zpl", { zpl: "^XA^FDx^FS^XZ", printer: p.id });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const q = new URL(fake.seen[0]!.url, "http://x").searchParams;
    expect(q.get("width")).toBe(String(p.loadedRoll.profile.widthMm));
    expect(q.get("height")).toBe(String(p.loadedRoll.profile.lengthMm));
    expect(q.get("dpmm")).toBe(String(dpmmFor(p.capabilities.dpi)));
  });

  it("INT-07 at most 20 labels per preview (truncated), parse errors → 422, no label → 422", async () => {
    const many = Array.from({ length: 25 }, (_, i) => `^XA^FD${i}^FS^XZ`).join("");
    const r = await t.admin.post("/render/zpl", { zpl: many });
    expect(r.data.labels).toHaveLength(20);
    expect(r.data.truncated).toBe(true);
    expect((await t.admin.post("/render/zpl", { zpl: "^XA^FDKAPUTT^XZ" })).data.code).toBe("zpl_invalid");
    expect((await t.admin.post("/render/zpl", { zpl: "kein zpl" })).status).toBe(422);
  });

  it("INT-07 labelize unreachable → 502 zpl_preview_failed", () =>
    withUrl("http://127.0.0.1:9", async () => {
      const r = await t.admin.post("/render/zpl", { zpl: ZPL });
      expect(r.status).toBe(502);
      expect(r.data.code).toBe("zpl_preview_failed");
    }));

  const REAL = process.env.TAGWERK_TEST_LABELIZE_URL;
  it.runIf(!!REAL)("INT-07 real labelize renders a 50×30 mm label at 203 dpi as a 400×240 px PNG", () =>
    withUrl(REAL, async () => {
      const r = await t.admin.post("/render/zpl", { zpl: ZPL, widthMm: 50, heightMm: 30, dpi: 203 });
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      expect(r.data.labels).toHaveLength(2);
      const png = Buffer.from(r.data.labels[0].png, "base64");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([400, 240]);
    }));
});
