// Local sidecar node: child process `tagwerk-node run --local`, supervised with restart backoff (spec 2.4).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

interface Log {
  info(o: object, m?: string): void;
  warn(o: object, m?: string): void;
}

export function findBinary(bin: string): string | null {
  if (isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) return existsSync(bin) ? bin : null;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const ext of process.platform === "win32" ? [".exe", ""] : [""]) {
      const p = join(dir, bin + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export class Sidecar {
  private child: ChildProcess | null = null;
  private stopped = false;
  private backoff = 1000;
  private timer?: NodeJS.Timeout;
  private opts: {
    bin: string;
    hubUrl: string;
    pin?: string;
    token: string;
    dataDir: string;
    log: Log;
    logLevel: string;
  };

  constructor(opts: {
    bin: string;
    hubUrl: string;
    pin?: string;
    token: string;
    dataDir: string;
    log: Log;
    logLevel: string;
  }) {
    this.opts = opts;
  }

  start(): boolean {
    const bin = findBinary(this.opts.bin);
    if (!bin) {
      this.opts.log.warn(
        { bin: this.opts.bin },
        "tagwerk-node binary not found – local node (test printer) disabled",
      );
      return false;
    }
    this.run(bin);
    return true;
  }

  private run(bin: string) {
    if (this.stopped) return;
    const started = Date.now();
    const child = spawn(bin, ["run", "--local", "--hub", this.opts.hubUrl, "--data-dir", this.opts.dataDir], {
      env: {
        ...process.env,
        TAGWERK_NODE_LOCAL_TOKEN: this.opts.token,
        ...(this.opts.pin ? { TAGWERK_NODE_LOCAL_PIN: this.opts.pin } : {}),
        TAGWERK_NODE_LOG: this.opts.logLevel === "silent" ? "error" : this.opts.logLevel,
      },
      stdio: ["ignore", "inherit", "inherit"],
    });
    this.child = child;
    this.opts.log.info({ pid: child.pid }, "local node started");
    child.on("exit", (code, signal) => {
      this.child = null;
      if (this.stopped) return;
      if (Date.now() - started > 60_000) this.backoff = 1000;
      this.opts.log.warn({ code, signal, restartInMs: this.backoff }, "local node exited – restarting");
      this.timer = setTimeout(() => this.run(bin), this.backoff);
      this.backoff = Math.min(30_000, this.backoff * 2);
    });
    child.on("error", (e) => this.opts.log.warn({ err: String(e) }, "local node spawn error"));
  }

  /** for tests: kill (the supervisor restarts it) */
  kill(signal: NodeJS.Signals = "SIGKILL") {
    this.child?.kill(signal);
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const c = this.child;
    if (!c) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        c.kill("SIGKILL");
        resolve();
      }, 3000);
      c.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      c.kill("SIGTERM");
    });
  }
}
