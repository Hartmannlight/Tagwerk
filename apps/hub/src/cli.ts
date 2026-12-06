#!/usr/bin/env node
// tagwerk-hub CLI: `openapi` (prints the OpenAPI document), `seed` (demo data for development).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
} else {
  console.error("usage: tagwerk-hub <openapi|seed>");
  process.exit(2);
}
