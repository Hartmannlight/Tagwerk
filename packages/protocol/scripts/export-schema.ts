import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { protocolJsonSchemas } from "../src/index.ts";
writeFileSync(join(import.meta.dirname, "..", "schema", "protocol.schema.json"), JSON.stringify(protocolJsonSchemas(), null, 2) + "\n");
