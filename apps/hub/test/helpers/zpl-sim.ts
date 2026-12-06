// ZPL printer simulator on TCP (spec 13: "TCP-Testserver"): answers ~HI, ~HS, ^HH and getvar, records every format
// and decodes ^GFA graphics (Z64 with CRC check, or hex) so tests can compare them with the hub's artifact.
// Also usable standalone: `node apps/hub/test/helpers/zpl-sim.ts 9100`.
import { createServer, type Server, type Socket } from "node:net";
import { inflateSync } from "node:zlib";

export interface ZplFormat {
  raw: string;
  pw: number | null;
  ll: number | null;
  fo: { x: number; y: number } | null;
  copies: number;
  graphic: { encoding: "z64" | "hex"; totalBytes: number; bytesPerRow: number; data: Buffer } | null;
}

function crc16(data: Buffer): number {
  let crc = 0;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function decodeGraphicField(field: string): { encoding: "z64" | "hex"; data: Buffer } {
  if (field.startsWith(":Z64:")) {
    const rest = field.slice(5);
    const i = rest.lastIndexOf(":");
    const b64 = rest.slice(0, i);
    const crc = parseInt(rest.slice(i + 1), 16);
    if (crc16(Buffer.from(b64, "latin1")) !== crc) throw new Error("Z64 CRC mismatch");
    return { encoding: "z64", data: inflateSync(Buffer.from(b64, "base64")) };
  }
  return { encoding: "hex", data: Buffer.from(field.replace(/\s+/g, ""), "hex") };
}

export function parseFormat(raw: string): ZplFormat {
  const num = (re: RegExp) => {
    const m = re.exec(raw);
    return m ? Number(m[1]) : null;
  };
  const fo = /\^FO(\d+),(\d+)/.exec(raw);
  const pq = /\^PQ(\d+)/.exec(raw);
  const gf = /\^GFA,(\d+),(\d+),(\d+),([^\^\n]*)/.exec(raw);
  let graphic: ZplFormat["graphic"] = null;
  if (gf) {
    const d = decodeGraphicField(gf[4]!);
    graphic = { encoding: d.encoding, totalBytes: Number(gf[2]), bytesPerRow: Number(gf[3]), data: d.data };
  }
  return {
    raw,
    pw: num(/\^PW(\d+)/),
    ll: num(/\^LL(\d+)/),
    fo: fo ? { x: Number(fo[1]), y: Number(fo[2]) } : null,
    copies: pq ? Number(pq[1]) : 1,
    graphic,
  };
}

export class ZplSimulator {
  server: Server;
  port = 0;
  formats: ZplFormat[] = [];
  commands: string[] = [];
  paperOut = false;
  paused = false;
  headOpen = false;
  model = "ZD421-203dpi";
  dpmm = 8;
  printWidth = 832;
  private sockets = new Set<Socket>();

  constructor() {
    this.server = createServer((s) => this.onConnection(s));
  }

  async start(port = 0, host = "127.0.0.1"): Promise<number> {
    await new Promise<void>((res) => this.server.listen(port, host, () => res()));
    this.port = (this.server.address() as { port: number }).port;
    return this.port;
  }

  async stop() {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((res) => this.server.close(() => res()));
  }

  private status(): string {
    const l1 = `030,${this.paperOut ? 1 : 0},${this.paused ? 1 : 0},0400,000,0,0,0,000,0,0,0`;
    const l2 = `001,0,${this.headOpen ? 1 : 0},0,0,2,6,0,00000000,1,000`;
    return `\x02${l1}\x03\r\n\x02${l2}\x03\r\n\x021234,0\x03\r\n`;
  }

  private onConnection(s: Socket) {
    this.sockets.add(s);
    let buf = "";
    s.on("close", () => this.sockets.delete(s));
    s.on("error", () => undefined);
    s.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      // queries (one per connection, spec 8.5)
      if (buf.includes("~HI")) {
        this.commands.push("~HI");
        s.end(`\x02${this.model},V84.20.18Z,${this.dpmm},8192KB\x03\r\n`);
        buf = "";
        return;
      }
      if (buf.includes("~HS")) {
        this.commands.push("~HS");
        s.end(this.status());
        buf = "";
        return;
      }
      if (buf.includes("^HH")) {
        this.commands.push("^HH");
        s.end(
          `\x02\r\n  +10.0               DARKNESS\r\n  4.0 IPS             PRINT SPEED\r\n  TEAR OFF            PRINT MODE\r\n  GAP/NOTCH           MEDIA TYPE\r\n  DIRECT-THERMAL      PRINT METHOD\r\n  ${this.printWidth}                 PRINT WIDTH\r\n  0400                LABEL LENGTH\r\n  +000                LABEL TOP\r\n  +000                LEFT POSITION\r\n\x03\r\n`,
        );
        buf = "";
        return;
      }
      if (buf.includes("getvar")) {
        this.commands.push("getvar");
        s.end('"SIM-0001"');
        buf = "";
        return;
      }
      // formats and tilde commands
      let i: number;
      while ((i = buf.indexOf("^XZ")) >= 0) {
        const raw = buf.slice(0, i + 3);
        buf = buf.slice(i + 3);
        const start = raw.indexOf("^XA");
        if (start > 0) this.commands.push(raw.slice(0, start).trim());
        this.formats.push(parseFormat(raw.slice(Math.max(0, start))));
      }
      const tilde = /^\s*(~[A-Z]{2}\d*)\s*$/.exec(buf);
      if (tilde) {
        this.commands.push(tilde[1]!);
        buf = "";
      }
    });
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("zpl-sim.ts")) {
  const sim = new ZplSimulator();
  const port = await sim.start(Number(process.argv[2] ?? 9100), process.env.ZPL_SIM_HOST ?? "0.0.0.0");
  console.log(`ZPL simulator on port ${port}`);
  // paper-out toggle for manual tests: kill -USR2 <pid>
  process.on("SIGUSR2", () => {
    sim.paperOut = !sim.paperOut;
    console.log(`paperOut=${sim.paperOut}`);
  });
  setInterval(() => {
    const f = sim.formats.shift();
    if (f)
      console.log(
        `format: PW=${f.pw} LL=${f.ll} PQ=${f.copies} graphic=${f.graphic?.encoding} ${f.graphic?.data.length ?? 0} bytes`,
      );
  }, 200);
}
