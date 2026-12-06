// Content-addressed blob store: <dataDir>/blobs/<first 2 hex>/<sha256> (spec 5.1).
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./lib/crypto.ts";

export class BlobStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }
  pathOf(id: string): string {
    const hex = id.startsWith("sha256:") ? id.slice(7) : id;
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`invalid blob id ${id}`);
    return join(this.dir, hex.slice(0, 2), hex);
  }
  put(bytes: Uint8Array): string {
    const hex = sha256(bytes);
    const id = `sha256:${hex}`;
    const p = this.pathOf(id);
    if (!existsSync(p)) {
      mkdirSync(join(this.dir, hex.slice(0, 2)), { recursive: true });
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, bytes);
      renameSync(tmp, p);
    }
    return id;
  }
  /** Moves a file (on the same file system, e.g. `<dataDir>/tmp`) into the store without reading it into memory. */
  async putFile(path: string): Promise<string> {
    const h = createHash("sha256");
    for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
    const hex = h.digest("hex");
    const id = `sha256:${hex}`;
    const p = this.pathOf(id);
    if (existsSync(p)) unlinkSync(path);
    else {
      mkdirSync(join(this.dir, hex.slice(0, 2)), { recursive: true });
      renameSync(path, p);
    }
    return id;
  }
  has(id: string): boolean {
    try {
      return existsSync(this.pathOf(id));
    } catch {
      return false;
    }
  }
  getSync(id: string): Buffer {
    return readFileSync(this.pathOf(id));
  }
  get(id: string): Promise<Buffer> {
    return readFile(this.pathOf(id));
  }
}
