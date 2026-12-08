// ADM-04, spec 13.5: backup while running → fresh install → restore; refusals for unsafe or tampered archives.
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBackup, restoreBackup, BackupError } from "../src/modules/backup/service.ts";
import { FakeNode } from "./helpers/fake-node.ts";
import { ADMIN, jobState, startTestHub, type TestHub } from "./helpers/harness.ts";

const work = mkdtempSync(join(tmpdir(), "tagwerk-backup-test-"));
let receiver: Server;
let receiverUrl: string;
const bodies: { sig: string; body: string }[] = [];

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push({ sig: String(req.headers["tagwerk-signature"]), body });
      res.end();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/`;
});
afterAll(async () => {
  await new Promise((r) => receiver.close(r));
  rmSync(work, { recursive: true, force: true });
});

async function download(t: TestHub, file: string) {
  const res = await fetch(`${t.base}/backup`, { method: "POST", headers: { cookie: t.admin.cookie, "X-Tagwerk-CSRF": "1" } });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="tagwerk-backup-\d{8}T\d{6}Z\.tar\.zst"/);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

describe("ADM-04 backup and restore", () => {
  it("ADM-04 backup → new installation → restore: users, templates, jobs, artifacts, counters, printers, node credentials, webhook secret", async () => {
    const a = await startTestHub();
    const node = a.node();
    await node.connect();
    const printerId = await node.attachedPrinter();
    a.hub.counters.create({ name: "box", prefix: "B-", pad: 3 });
    const job = await a.admin.post("/print", { template: "qf-text", data: { text: "Backup" }, printer: printerId });
    const done = await jobState(a.admin, job.data.id, ["completed"]);
    const wh = await a.admin.post("/webhooks", { name: "Backup", url: receiverUrl, events: ["*"] });
    const secret: string = wh.data.secret;
    // a paired node (e.g. the Pi) – its credential must survive; the local sidecar gets a fresh token on every start
    const tok = await a.admin.post("/nodes/pairing-tokens", {});
    const paired = await a.client().post("/nodes/pair", { pairingToken: tok.data.token, name: "pi", platform: "linux/aarch64", version: "0.1.0" });
    expect(paired.status).toBe(201);
    const pi = new FakeNode(a.wsUrl, paired.data.credential);
    const piWelcome = await pi.connect();
    pi.close();
    const key = await a.admin.post("/api-keys", { name: "erp", scopes: ["print"] });

    // operators may not download backups
    expect((await a.client().post("/backup")).status).toBe(401);
    const file = join(work, "full.tar.zst");
    await download(a, file);
    await a.close();

    // the archive: manifest first, then db, blobs and secrets – no lock files
    const tar = zstdDecompressSync(readFileSync(file));
    expect(tar.toString("utf8", 0, 13)).toBe("manifest.json");
    const manifest = JSON.parse(tar.toString("utf8", 512, 512 + parseInt(tar.toString("latin1", 124, 135), 8)));
    expect(manifest.format).toBe("tagwerk.backup/1");
    const paths: string[] = manifest.files.map((f: { path: string }) => f.path);
    expect(paths).toContain("tagwerk.db");
    expect(paths).toContain("secrets/master.key");
    expect(paths.some((p) => p.startsWith("blobs/"))).toBe(true);
    expect(paths.some((p) => p.endsWith(".lock"))).toBe(false);

    // fresh installation
    const dataDir = join(work, "restored");
    const m = await restoreBackup({ dataDir, inFile: file });
    expect(m.files.length).toBe(paths.length);
    const b = await startTestHub({ dataDir }, { setup: false });
    try {
      const login = await b.admin.post("/auth/login", ADMIN);
      expect(login.status).toBe(200);
      const j = (await b.admin.get(`/jobs/${job.data.id}`)).data;
      expect(j).toMatchObject({ state: "completed", labelsDone: 1 });
      const png = await b.admin.get(done.labels[0].url.replace("/api/v1", ""));
      expect(png.status).toBe(200);
      expect(png.headers.get("content-type")).toBe("image/png");
      expect(b.hub.counters.get("box")).toBeTruthy();
      expect((await b.admin.get(`/printers/${printerId}`)).status).toBe(200);
      // the paired node's credential still works after the restore (M9 acceptance)
      const again = new FakeNode(b.wsUrl, paired.data.credential);
      try {
        expect((await again.connect()).nodeId).toBe(piWelcome.nodeId);
      } finally {
        again.close();
      }
      expect((await b.admin.get("/api-keys")).data.items.map((k: { id: string }) => k.id)).toContain(key.data.id);
      // the encrypted webhook secret still signs correctly → master key came along
      bodies.length = 0;
      expect((await b.admin.post(`/webhooks/${wh.data.id}/test`)).data.ok).toBe(true);
      const { sig, body } = bodies.at(-1)!;
      const [, ts, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(sig)!;
      expect(v1).toBe(createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex"));

      // refusals: running hub, existing data without --force
      await expect(restoreBackup({ dataDir, inFile: file, force: true })).rejects.toMatchObject({ code: "hub_running" });
    } finally {
      await b.close();
      // b.close() removed only its own temp dir; dataDir stays
    }
    await expect(restoreBackup({ dataDir, inFile: file })).rejects.toMatchObject({ code: "data_dir_not_empty" });
    expect((await restoreBackup({ dataDir, inFile: file, force: true })).files.length).toBe(paths.length);
    expect(existsSync(join(dataDir, "tagwerk.db"))).toBe(true);
  });

  it("rejects tampered content and paths outside the data directory", async () => {
    const src = mkdtempSync(join(work, "src-"));
    const a = await startTestHub({ dataDir: src });
    const file = join(work, "small.tar.zst");
    await createBackup({ dataDir: src, sqlite: a.hub.sqlite, version: "test", outFile: file });
    await a.close();
    const tar = zstdDecompressSync(readFileSync(file));

    // flip one byte inside the database entry (second header at 512 + padded manifest)
    const mlen = parseInt(tar.toString("latin1", 124, 135), 8);
    const dbHeader = 512 + Math.ceil(mlen / 512) * 512;
    expect(tar.toString("utf8", dbHeader, dbHeader + 10)).toBe("tagwerk.db");
    const bad = Buffer.from(tar);
    bad[dbHeader + 512 + 100] ^= 0xff;
    writeFileSync(join(work, "bad.tar.zst"), zstdCompressSync(bad));
    await expect(restoreBackup({ dataDir: join(work, "t1"), inFile: join(work, "bad.tar.zst") })).rejects.toMatchObject({ code: "backup_checksum" });
    expect(existsSync(join(work, "t1", "tagwerk.db"))).toBe(false);

    // rename the db entry to a path traversal (fix the header checksum so only the path check can catch it)
    const evil = Buffer.from(tar);
    evil.fill(0, dbHeader, dbHeader + 100);
    evil.write("../evil.db", dbHeader, "utf8");
    evil.write("        ", dbHeader + 148, "latin1");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += evil[dbHeader + i]!;
    evil.write(sum.toString(8).padStart(6, "0") + "\0 ", dbHeader + 148, "latin1");
    writeFileSync(join(work, "evil.tar.zst"), zstdCompressSync(evil));
    const err = await restoreBackup({ dataDir: join(work, "t2"), inFile: join(work, "evil.tar.zst") }).catch((e) => e);
    expect(err).toBeInstanceOf(BackupError);
    expect(err.code).toBe("backup_unsafe_path");
    expect(existsSync(join(work, "evil.db"))).toBe(false);
  });
});

