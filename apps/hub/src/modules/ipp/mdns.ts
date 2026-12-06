// mDNS/DNS-SD announcement of shared printers (spec 9.7) via bonjour-service. A changed printer (name, roll, state
// of the share) is withdrawn and announced again, so clients re-query the attributes (spec 9.4).
import { Bonjour, type Service, type ServiceConfig } from "bonjour-service";
import type { Hub } from "../../hub.ts";
import type { PrinterRow } from "../printers/service.ts";
import type { IppServer } from "./server.ts";

export interface Publisher {
  publish(config: ServiceConfig): Pick<Service, "stop">;
  destroy(): void;
}

/** TXT record (spec 9.7) */
export function ippTxt(
  p: Pick<PrinterRow, "ippSlug" | "ippUuid" | "location">,
  o: { makeModel: string; adminUrl: string; dpi: number; secure: boolean; media: string },
): Record<string, string> {
  return {
    txtvers: "1",
    qtotal: "1",
    rp: `ipp/print/${p.ippSlug}`,
    ty: o.makeModel,
    adminurl: o.adminUrl,
    note: p.location ?? "",
    pdl: "application/pdf,image/pwg-raster,image/urf,image/jpeg,image/png",
    URF: `V1.4,CP1,W8,RS${o.dpi}`,
    UUID: p.ippUuid,
    Color: "F",
    Duplex: "F",
    kind: "label",
    // not read by clients; makes a roll change a TXT change (spec 9.4)
    "x-media": o.media,
    ...(o.secure ? { TLS: "1.2" } : {}),
  };
}

export class IppAnnouncer {
  private hub: Hub;
  private ipp: IppServer;
  private bonjour: Publisher;
  private services = new Map<string, { sig: string; services: Pick<Service, "stop">[] }>();
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: () => void;

  constructor(hub: Hub, ipp: IppServer, publisher?: Publisher) {
    this.hub = hub;
    this.ipp = ipp;
    this.bonjour = publisher ?? (new Bonjour(undefined, (e: Error) => hub.log.warn({ err: String(e), mod: "mdns" }, "mDNS error")) as Publisher);
    this.unsubscribe = hub.bus.subscribe((e) => {
      if (e.type.startsWith("printer.") || e.type.startsWith("media.") || e.type.startsWith("roll.")) this.schedule();
    });
    this.sync();
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sync();
    }, 300);
    this.timer.unref();
  }

  /** Publishes/withdraws services so they match the shared printers. */
  sync() {
    const want = new Map<string, { sig: string; configs: ServiceConfig[] }>();
    for (const p of this.hub.printers.list()) {
      if (!p.adopted || !p.ippEnabled) continue;
      const ctx = this.ipp.context(p);
      const txt = ippTxt(p, {
        makeModel: `${ctx.make} ${ctx.model}`,
        adminUrl: ctx.studioUrl,
        dpi: ctx.caps.dpi,
        secure: this.ipp.secure,
        media: ctx.default.name,
      });
      const name = `${p.name} (Tagwerk)`.slice(0, 63);
      const port = this.ipp.port();
      const configs: ServiceConfig[] = [{ name, type: "ipp", protocol: "tcp", port, txt, subtypes: ["universal"] }];
      if (this.ipp.secure) configs.push({ name, type: "ipps", protocol: "tcp", port, txt, subtypes: ["universal"] });
      want.set(p.id, { sig: JSON.stringify(configs), configs });
    }
    for (const [id, cur] of this.services) {
      const w = want.get(id);
      if (w && w.sig === cur.sig) continue;
      for (const s of cur.services) s.stop();
      this.services.delete(id);
    }
    for (const [id, w] of want) {
      if (this.services.has(id)) continue;
      try {
        this.services.set(id, { sig: w.sig, services: w.configs.map((c) => this.bonjour.publish(c)) });
      } catch (e) {
        this.hub.log.warn({ err: String(e), mod: "mdns", printerId: id }, "mDNS publish failed");
      }
    }
  }

  get published(): string[] {
    return [...this.services.keys()];
  }

  close() {
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    for (const cur of this.services.values()) for (const s of cur.services) s.stop();
    this.services.clear();
    this.bonjour.destroy();
  }
}
