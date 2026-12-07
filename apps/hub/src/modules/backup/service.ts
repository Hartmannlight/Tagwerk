// Backup and restore (spec 13.5, ADM-04): `tagwerk-backup-<time>.tar.zst` with the database (SQLite online backup),
// blobs, secrets and the local node's state, plus a manifest with checksums and version.
// The tar writer/reader is a minimal ustar implementation (regular files only); compression is Node's built-in zstd.
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  type Stats,
} from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Writable } from "node:stream";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import type Database from "better-sqlite3";

export const BACKUP_FORMAT = "tagwerk.backup/1";
/** what goes into a backup, relative to the data dir */
const ROOTS = ["blobs", "secrets", "node"] as const;
/** never copied: lock files and the node's runtime scratch */
const SKIP = new Set(["node/node.lock"]);
const LOCK = "hub.lock";
const LOCK_FRESH_MS = 30_000;

export interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
}
export interface Manifest {
  format: typeof BACKUP_FORMAT;
  version: string;
  createdAt: string;
  files: ManifestFile[];
}

export class BackupError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// ------------------------------------------------------------------------------------------------ hub lock
/** The running hub keeps `<dataDir>/hub.lock` fresh, so a restore can refuse to run underneath it. */
export function holdHubLock(dataDir: string): () => void {
  const file = join(dataDir, LOCK);
  const write = () => {
    const fd = openSync(file, "w");
    writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    closeSync(fd);
  };
  write();
  const timer = setInterval(write, 10_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    rmSync(file, { force: true });
  };
}
function hubRunning(dataDir: string): boolean {
  const file = join(dataDir, LOCK);
  return existsSync(file) && Date.now() - statSync(file).mtimeMs < LOCK_FRESH_MS;
}

// ------------------------------------------------------------------------------------------------ tar (ustar)
function octal(n: number, len: number): string {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}
function tarHeader(path: string, size: number, mtime: number, mode: number): Buffer {
  const h = Buffer.alloc(512);
  let name = path;
  let prefix = "";
  if (Buffer.byteLength(path) > 100) {
    const cut = path.lastIndexOf("/", 155);
    prefix = path.slice(0, cut);
    name = path.slice(cut + 1);
    if (cut < 0 || Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long: ${path}`);
  }
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode & 0o7777, 8), 100, "latin1");
  h.write(octal(0, 8), 108, "latin1");
  h.write(octal(0, 8), 116, "latin1");
  h.write(octal(size, 12), 124, "latin1");
  h.write(octal(Math.floor(mtime / 1000), 12), 136, "latin1");
  h.write("        ", 148, "latin1");
  h.write("0", 156, "latin1");
  h.write("ustar\0", 257, "latin1");
  h.write("00", 263, "latin1");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, "latin1");
  return h;
}
const pad = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);

async function* tarEntries(entries: { path: string; file?: string; data?: Buffer; stat?: Stats }[]): AsyncGenerator<Buffer> {
  for (const e of entries) {
    if (e.data) {
      yield tarHeader(e.path, e.data.length, Date.now(), 0o644);
      yield e.data;
      yield pad(e.data.length);
      continue;
    }
    const st = e.stat!;
    yield tarHeader(e.path, st.size, st.mtimeMs, st.mode);
    let n = 0;
    for await (const chunk of createReadStream(e.file!)) {
      n += (chunk as Buffer).length;
      yield chunk as Buffer;
    }
    if (n !== st.size) throw new Error(`file changed during backup: ${e.path}`);
    yield pad(st.size);
  }
  yield Buffer.alloc(1024);
}

/** Streaming ustar reader: calls `onFile` for each regular file with its content chunks. */
class TarReader extends Writable {
  private buf: Buffer = Buffer.alloc(0);
  private cur: { path: string; left: number; padding: number; sink: FileSink } | null = null;
  private ended = false;
  private readonly open: (path: string, size: number, mode: number) => FileSink;
  constructor(open: (path: string, size: number, mode: number) => FileSink) {
    super();
    this.open = open;
  }
  override _write(chunk: Buffer, _enc: string, cb: (e?: Error | null) => void) {
    try {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.drain();
      cb();
    } catch (e) {
      cb(e as Error);
    }
  }
  override _final(cb: (e?: Error | null) => void) {
    if (this.cur) cb(new BackupError("backup_truncated", "Sicherung ist unvollständig"));
    else cb();
  }
  private drain() {
    for (;;) {
      if (this.ended) return;
      if (this.cur) {
        if (this.cur.left > 0) {
          if (!this.buf.length) return;
          const take = Math.min(this.cur.left, this.buf.length);
          this.cur.sink.write(this.buf.subarray(0, take));
          this.buf = this.buf.subarray(take);
          this.cur.left -= take;
          if (this.cur.left > 0) return;
          this.cur.sink.close();
        }
        if (this.buf.length < this.cur.padding) return;
        this.buf = this.buf.subarray(this.cur.padding);
        this.cur = null;
      }
      if (this.buf.length < 512) return;
      const h = this.buf.subarray(0, 512);
      this.buf = this.buf.subarray(512);
      if (h.every((b) => b === 0)) {
        this.ended = true;
        return;
      }
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
      if (sum !== parseInt(h.toString("latin1", 148, 156).replace(/\0.*$/, "").trim(), 8))
        throw new BackupError("backup_corrupt", "Sicherung ist beschädigt (Tar-Prüfsumme)");
      const str = (a: number, b: number) => h.toString("utf8", a, b).replace(/\0.*$/s, "");
      const prefix = str(345, 500);
      const path = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
      const size = parseInt(str(124, 136).trim() || "0", 8);
      const mode = parseInt(str(100, 108).trim() || "644", 8);
      const type = h.toString("latin1", 156, 157);
      if (type !== "0" && type !== "\0") throw new BackupError("backup_corrupt", `Unerwarteter Eintrag in der Sicherung: ${path}`);
      this.cur = { path, left: size, padding: (512 - (size % 512)) % 512, sink: this.open(path, size, mode) };
      if (size === 0) {
        this.cur.sink.close();
        this.cur.left = 0;
      }
    }
  }
}

interface FileSink {
  write(b: Buffer): void;
  close(): void;
}

// ------------------------------------------------------------------------------------------------ backup
function listFiles(dataDir: string): { path: string; file: string; stat: Stats }[] {
  const out: { path: string; file: string; stat: Stats }[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, d.name);
      const path = relative(dataDir, file).split(sep).join("/");
      if (SKIP.has(path)) continue;
      if (d.isDirectory()) walk(file);
      else if (d.isFile()) out.push({ path, file, stat: statSync(file) });
    }
  };
  for (const r of ROOTS) walk(join(dataDir, r));
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const c of createReadStream(file)) h.update(c as Buffer);
  return h.digest("hex");
}

/**
 * Writes a backup of `dataDir` to `outFile`. `sqlite` is an open handle on `<dataDir>/tagwerk.db` (the hub's own,
 * or a read-only one from the CLI); the online backup API gives a consistent copy while the hub keeps running.
 */
export async function createBackup(opts: { dataDir: string; sqlite: Database.Database; version: string; outFile: string }): Promise<Manifest> {
  const tmpDir = join(opts.dataDir, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const dbCopy = join(tmpDir, `backup-${process.pid}-${Date.now()}.db`);
  try {
    await opts.sqlite.backup(dbCopy);
    const files = [{ path: "tagwerk.db", file: dbCopy, stat: statSync(dbCopy) }, ...listFiles(opts.dataDir)];
    const manifest: Manifest = {
      format: BACKUP_FORMAT,
      version: opts.version,
      createdAt: new Date().toISOString(),
      files: [],
    };
    for (const f of files) manifest.files.push({ path: f.path, size: f.stat.size, sha256: await sha256File(f.file) });
    const entries = [{ path: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) }, ...files];
    mkdirSync(dirname(resolve(opts.outFile)), { recursive: true });
    await pipeline(Readable.from(tarEntries(entries)), createZstdCompress(), createWriteStream(opts.outFile));
    return manifest;
  } finally {
    rmSync(dbCopy, { force: true });
  }
}

// ------------------------------------------------------------------------------------------------ restore
function safePath(path: string): string {
  const norm = posix.normalize(path);
  if (
    path.includes("\\") ||
    path.includes("\0") ||
    posix.isAbsolute(path) ||
    norm !== path ||
    norm.split("/").includes("..") ||
    !(norm === "manifest.json" || norm === "tagwerk.db" || ROOTS.some((r) => norm.startsWith(`${r}/`)))
  )
    throw new BackupError("backup_unsafe_path", `Unzulässiger Pfad in der Sicherung: ${path}`);
  return norm;
}

/**
 * Restores a backup into `dataDir`. Refuses while a hub is running on the directory, and – unless `force` – when the
 * directory already holds data. Everything is extracted to a staging directory and verified against the manifest
 * (checksums, sizes, no extra or missing files) before the existing data is replaced.
 */
export async function restoreBackup(opts: { dataDir: string; inFile: string; force?: boolean }): Promise<Manifest> {
  const dataDir = resolve(opts.dataDir);
  mkdirSync(dataDir, { recursive: true });
  if (hubRunning(dataDir)) throw new BackupError("hub_running", "Der Hub läuft noch auf diesem Datenverzeichnis – erst stoppen");
  const existing = ["tagwerk.db", ...ROOTS].filter((p) => existsSync(join(dataDir, p)));
  if (existing.length && !opts.force)
    throw new BackupError("data_dir_not_empty", `Datenverzeichnis enthält bereits Daten (${existing.join(", ")}); mit --force überschreiben`);

  const stage = join(dataDir, `.restore-${Date.now()}`);
  mkdirSync(stage, { recursive: true });
  try {
    const seen = new Map<string, { size: number; sha256: string }>();
    let manifestText = "";
    const reader = new TarReader((raw, _size, mode) => {
      const path = safePath(raw);
      if (seen.has(path)) throw new BackupError("backup_corrupt", `Doppelter Eintrag: ${path}`);
      const hash = createHash("sha256");
      let size = 0;
      if (path === "manifest.json") {
        const parts: Buffer[] = [];
        return {
          write: (b) => parts.push(Buffer.from(b)),
          close: () => {
            manifestText = Buffer.concat(parts).toString("utf8");
            seen.set(path, { size: 0, sha256: "" });
          },
        };
      }
      const target = join(stage, ...path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      const fd = openSync(target, "w", path.startsWith("secrets/") ? 0o600 : mode & 0o777 || 0o644);
      return {
        write: (b) => {
          hash.update(b);
          size += b.length;
          writeSync(fd, b);
        },
        close: () => {
          fsyncSync(fd);
          closeSync(fd);
          seen.set(path, { size, sha256: hash.digest("hex") });
        },
      };
    });
    await pipeline(createReadStream(opts.inFile), createZstdDecompress(), reader);

    let manifest: Manifest;
    try {
      manifest = JSON.parse(manifestText) as Manifest;
    } catch {
      throw new BackupError("backup_corrupt", "Sicherung ohne gültiges Manifest");
    }
    if (manifest.format !== BACKUP_FORMAT) throw new BackupError("backup_format", `Unbekanntes Sicherungsformat: ${String(manifest.format)}`);
    const listed = new Set(manifest.files.map((f) => f.path));
    for (const f of manifest.files) {
      const got = seen.get(f.path);
      if (!got) throw new BackupError("backup_corrupt", `Datei fehlt in der Sicherung: ${f.path}`);
      if (got.size !== f.size || got.sha256 !== f.sha256) throw new BackupError("backup_checksum", `Prüfsumme stimmt nicht: ${f.path}`);
    }
    for (const p of seen.keys()) if (p !== "manifest.json" && !listed.has(p)) throw new BackupError("backup_corrupt", `Nicht im Manifest: ${p}`);
    if (!listed.has("tagwerk.db")) throw new BackupError("backup_corrupt", "Sicherung ohne Datenbank");

    // swap: remove the old data, move the verified staging content in
    for (const p of ["tagwerk.db", "tagwerk.db-wal", "tagwerk.db-shm", ...ROOTS]) rmSync(join(dataDir, p), { recursive: true, force: true });
    for (const p of ["tagwerk.db", ...ROOTS]) if (existsSync(join(stage, p))) renameSync(join(stage, p), join(dataDir, p));
    mkdirSync(join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
