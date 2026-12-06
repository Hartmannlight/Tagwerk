// Hub entry point.
import { loadConfig } from "./config.ts";
import { createHub } from "./hub.ts";
import { buildApp } from "./http/app.ts";

const config = loadConfig();
const hub = await createHub(config);
const app = await buildApp(hub);
await app.listen({ port: config.httpPort, host: "0.0.0.0" });
const addr = app.server.address();
const port = typeof addr === "object" && addr ? addr.port : config.httpPort;
hub.startBackground(port);
const ippPort = await hub.startIpp(config.ippPort);
hub.log.info({ port, ippPort, dataDir: config.dataDir, needsSetup: hub.auth.needsSetup() }, "tagwerk hub ready");

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  hub.log.info({ signal }, "shutting down");
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await app.close().catch(() => {});
  await hub.close().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
