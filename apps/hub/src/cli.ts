#!/usr/bin/env node
// tagwerk-hub CLI: `openapi` (prints the OpenAPI document), `seed` (demo data for development),
// `backup --out <file>` and `restore --in <file> [--force]` (spec 13.5).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { BackupError, createBackup, restoreBackup } from "./modules/backup/service.ts";
import { HUB_VERSION } from "./modules/nodes/gateway.ts";
import { loadConfig } from "./config.ts";
import { createHub } from "./hub.ts";
import { buildApp } from "./http/app.ts";

const cmd = process.argv[2];
if (cmd === "openapi") {
  const config = loadConfig(process.env, {
    dataDir: mkdtempSync(join(tmpdir(), "tagwerk-openapi-")),
    logLevel: "silent",
    localNode: false,
    renderWorkers: 1,
  });
  const hub = await createHub(config);
  const app = await buildApp(hub);
  await app.ready();
  process.stdout.write(JSON.stringify(app.swagger(), null, 2) + "\n");
  await app.close();
  await hub.close();
} else if (cmd === "seed") {
  const config = loadConfig(process.env, { logLevel: "info", localNode: false, renderWorkers: 1 });
  const hub = await createHub(config);
  if (hub.auth.needsSetup()) {
    await hub.auth.createUser({
      username: "admin",
      password: process.env.TAGWERK_SEED_PASSWORD ?? "tagwerk-dev-admin",
      displayName: "Admin",
      role: "admin",
    });
    await hub.auth.createUser({
      username: "operator",
      password: process.env.TAGWERK_SEED_PASSWORD ?? "tagwerk-dev-operator",
      displayName: "Operator",
      role: "operator",
    });
    console.log(
      "seeded users admin/operator (passwords from TAGWERK_SEED_PASSWORD or the dev defaults in src/cli.ts)",
    );
  } else console.log("already set up – nothing to seed");
  await hub.close();
} else if (cmd === "backup" || cmd === "restore") {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: { out: { type: "string" }, in: { type: "string" }, force: { type: "boolean" }, "data-dir": { type: "string" } },
  });
  const dataDir = resolve(values["data-dir"] ?? process.env.TAGWERK_DATA_DIR ?? "/data");
  try {
    if (cmd === "backup") {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const out = values.out ?? `tagwerk-backup-${stamp}.tar.zst`;
      const sqlite = new Database(join(dataDir, "tagwerk.db"), { readonly: true, fileMustExist: true });
      const m = await createBackup({ dataDir, sqlite, version: HUB_VERSION, outFile: out });
      sqlite.close();
      console.log(`backup written: ${out} (${m.files.length} files, version ${m.version})`);
    } else {
      if (!values.in) throw new BackupError("usage", "--in <file> fehlt");
      const m = await restoreBackup({ dataDir, inFile: values.in, force: values.force });
      console.log(`restored ${m.files.length} files from ${m.createdAt} (version ${m.version}) into ${dataDir}`);
    }
  } catch (e) {
    console.error(e instanceof BackupError ? `${e.code}: ${e.message}` : e);
    process.exit(1);
  }
} else {
  console.error("usage: tagwerk-hub <openapi|seed|backup --out FILE|restore --in FILE [--force]> [--data-dir DIR]");
  process.exit(2);
}
