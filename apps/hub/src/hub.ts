// Composition root: wires DB, services, render pool, gateway, dispatcher (used by main.ts and tests).
import { loadTls, type TlsInfo } from "./http/tls.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import pino, { type Logger } from "pino";
import { BlobStore } from "./blobs.ts";
import type { Config } from "./config.ts";
import { openDatabase, type Db } from "./db/index.ts";
import { randomBase62 } from "./lib/crypto.ts";
import { AssetService } from "./modules/assets/service.ts";
import { AuthService } from "./modules/auth/service.ts";
import { CounterService } from "./modules/counters/service.ts";
import { EventBus } from "./modules/events/bus.ts";
import { Dispatcher } from "./modules/jobs/dispatcher.ts";
import { JobService } from "./modules/jobs/service.ts";
import { BatchService } from "./modules/jobs/batches.ts";
import { MediaService } from "./modules/media/service.ts";
import { NodeGateway } from "./modules/nodes/gateway.ts";
import { NodeService } from "./modules/nodes/service.ts";
import { Sidecar } from "./modules/nodes/sidecar.ts";
import { PrinterService } from "./modules/printers/service.ts";
import { RenderPool } from "./modules/render/pool.ts";
import { SettingsService } from "./modules/settings/service.ts";
import { ZplPreview } from "./modules/render/zpl-preview.ts";
import { AuditService } from "./modules/system/audit.ts";
import { StatsService } from "./modules/stats/service.ts";
import { OidcService } from "./modules/auth/oidc.ts";
import { TemplateService } from "./modules/templates/service.ts";
import { DraftService } from "./modules/templates/drafts.ts";
import { TemplateTransfer } from "./modules/templates/transfer.ts";
import { IppServer } from "./modules/ipp/server.ts";
import { IppAnnouncer } from "./modules/ipp/mdns.ts";
import { holdHubLock } from "./modules/backup/service.ts";
import { SecretBox } from "./lib/secrets.ts";
import { TargetService } from "./modules/targets/service.ts";
import { WebhookService } from "./modules/webhooks/service.ts";

export interface Hub {
  config: Config;
  /** own TLS (null → plain HTTP, e.g. behind a reverse proxy) */
  tls: TlsInfo | null;
  zplPreview: ZplPreview;
  log: Logger;
  db: Db;
  sqlite: Database.Database;
  blobs: BlobStore;
  bus: EventBus;
  auth: AuthService;
  settings: SettingsService;
  audit: AuditService;
  stats: StatsService;
  oidc: OidcService;
  assets: AssetService;
  templates: TemplateService;
  drafts: DraftService;
  transfer: TemplateTransfer;
  media: MediaService;
  targets: TargetService;
  webhooks: WebhookService;
  secrets: SecretBox;
  counters: CounterService;
  printers: PrinterService;
  nodes: NodeService;
  pool: RenderPool;
  jobs: JobService;
  batches: BatchService;
  gateway: NodeGateway;
  dispatcher: Dispatcher;
  localNodeToken: string;
  sidecar: Sidecar | null;
  startedAt: number;
  /** bound HTTP port (set by startBackground) */
  httpPort: number | null;
  /** IPP server (spec 9), null until startIpp */
  ipp: IppServer | null;
  /** starts the IPP server on `port` (0 = random); returns the bound port */
  startIpp(port: number, host?: string, opts?: { mdns?: boolean }): Promise<number>;
  /** mDNS announcer of the shared printers (spec 9.7), null when TAGWERK_MDNS=false */
  mdns: IppAnnouncer | null;
  /** starts sidecar + maintenance; call after the HTTP server listens */
  startBackground(port: number): void;
  close(): Promise<void>;
}

export async function createHub(config: Config, opts: { log?: Logger } = {}): Promise<Hub> {
  const log =
    opts.log ??
    pino({
      level: config.logLevel,
      // spec 12: secrets never appear in logs
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "*.token",
          "*.password",
          "*.secret",
          "*.credential",
          "*.pairingToken",
        ],
        censor: "[redacted]",
      },
    });
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(join(config.dataDir, "secrets"), { recursive: true, mode: 0o700 });
  const releaseLock = holdHubLock(config.dataDir);
  const { db, sqlite } = await openDatabase(join(config.dataDir, "tagwerk.db"), log);
  const blobs = new BlobStore(join(config.dataDir, "blobs"));
  const bus = new EventBus(db);
  const auth = new AuthService(db);
  const settings = new SettingsService(db, { defaultMaxLabelsPerJob: config.maxLabelsPerJob });
  const audit = new AuditService(db);
  const assets = new AssetService(db, blobs);
  await assets.registerBundledFonts();
  const templates = new TemplateService(db, bus);
  templates.seedQuickFormats();
  const media = new MediaService(db, bus);
  media.seedDefaults();
  const counters = new CounterService(db);
  const printers = new PrinterService(db, bus, media);
  const nodes = new NodeService(db);
  const secrets = SecretBox.fromDataDir(config.dataDir);
  const targets = new TargetService(db, printers, media);
  const webhooks = new WebhookService({ db, bus, secrets, settings, log });
  webhooks.start();
  const tls = loadTls(config.tlsCert, config.tlsKey);
  const localNodeToken = `twn_${randomBase62(32)}`;
  nodes.ensureLocalNode(localNodeToken);
  const pool = new RenderPool({ blobDir: blobs.dir, size: config.renderWorkers });
  const jobs = new JobService({
    db,
    bus,
    blobs,
    templates,
    printers,
    media,
    counters,
    settings,
    assets,
    pool,
    targets,
    config,
  });
  const batches = new BatchService({ db, bus, jobs });
  const gateway = new NodeGateway({ nodes, printers, jobs, bus, log: log.child({ mod: "nodes" }) });
  const dispatcher = new Dispatcher({ jobs, printers, gateway });
  jobs.recover();
  dispatcher.start();

  const timers: NodeJS.Timeout[] = [];
  let sidecar: Sidecar | null = null;

  const hub: Hub = {
    config,
    tls,
    zplPreview: new ZplPreview(config.labelizeUrl),
    log,
    db,
    sqlite,
    blobs,
    bus,
    auth,
    settings,
    audit,
    stats: new StatsService(sqlite, () => settings.get().timeZone),
    oidc: new OidcService(config),
    assets,
    templates,
    drafts: new DraftService(db),
    transfer: new TemplateTransfer(templates, assets, blobs),
    media,
    targets,
    webhooks,
    secrets,
    counters,
    printers,
    nodes,
    pool,
    jobs,
    batches,
    gateway,
    dispatcher,
    localNodeToken,
    get sidecar() {
      return sidecar;
    },
    startedAt: Date.now(),
    httpPort: null,
    ipp: null,
    mdns: null,
    async startIpp(port: number, host?: string, opts: { mdns?: boolean } = {}) {
      const s = new IppServer(hub);
      const bound = await s.listen(port, host);
      hub.ipp = s;
      printers.ippUri = (slug) => s.printerUri(slug);
      if (opts.mdns ?? config.mdns) hub.mdns = new IppAnnouncer(hub, s);
      return bound;
    },
    startBackground(port: number) {
      hub.httpPort = port;
      if (config.localNode && config.localNodeBin) {
        sidecar = new Sidecar({
          bin: config.localNodeBin,
          // with own TLS the sidecar connects via wss and pins the hub's own certificate
          hubUrl: `${tls ? "wss" : "ws"}://127.0.0.1:${port}/node`,
          pin: tls?.fingerprint,
          token: localNodeToken,
          dataDir: join(config.dataDir, "node"),
          log: log.child({ mod: "sidecar" }),
          logLevel: config.logLevel,
        });
        if (!sidecar.start()) sidecar = null;
      }
      // maintenance (spec 2.4/5.7): hourly
      const maint = setInterval(() => {
        try {
          auth.pruneSessions();
          bus.prune(new Date(Date.now() - 30 * 86400_000).toISOString());
        } catch (e) {
          log.warn({ err: String(e) }, "maintenance failed");
        }
      }, 3600_000);
      maint.unref();
      timers.push(maint);
    },
    async close() {
      for (const t of timers) clearInterval(t);
      webhooks.stop();
      hub.mdns?.close();
      await hub.ipp?.close();
      dispatcher.stop();
      jobs.stop();
      gateway.close();
      await sidecar?.stop();
      await pool.close();
      sqlite.close();
      releaseLock();
    },
  };
  return hub;
}
