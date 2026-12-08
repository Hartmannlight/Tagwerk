import { eq } from "drizzle-orm";
import { schema, type Db } from "../../db/index.ts";

export interface HubSettings {
  hubName: string;
  locale: "de" | "en";
  timeZone: string;
  allowRemoteImages: boolean;
  showTestPrinter: boolean;
  defaultMaxLabelsPerJob: number;
  /** stricter limit for system-printer jobs (spec 9.5: accidental multi-page PDFs, D-147) */
  ippMaxLabelsPerJob: number;
  /** webhooks may target loopback/private addresses (spec 6.5; default true: home network) */
  allowPrivateWebhookTargets: boolean;
  /** requests per minute and API key (spec 6.2) */
  apiKeyRateLimitPerMinute: number;
  /** D-172: printers a kiosk user may print on (empty: none) */
  kioskPrinterIds: string[];
  /** D-172: templates (ids, quick formats "qf-…" included) a kiosk user may print (empty: all quick formats) */
  kioskTemplateIds: string[];
}

export class SettingsService {
  private db: Db;
  private defaults: HubSettings;
  constructor(db: Db, defaults: Partial<HubSettings> = {}) {
    this.db = db;
    this.defaults = {
      hubName: "Tagwerk",
      locale: "de",
      timeZone: "Europe/Berlin",
      allowRemoteImages: false,
      showTestPrinter: true,
      defaultMaxLabelsPerJob: 50,
      ippMaxLabelsPerJob: 20,
      allowPrivateWebhookTargets: true,
      apiKeyRateLimitPerMinute: 600,
      kioskPrinterIds: [],
      kioskTemplateIds: [],
      ...defaults,
    };
  }
  get(): HubSettings {
    const rows = this.db.select().from(schema.settings).all();
    const out = { ...this.defaults } as Record<string, unknown>;
    for (const r of rows) out[r.key] = r.value;
    return out as unknown as HubSettings;
  }
  set(patch: Partial<HubSettings>) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      const exists = this.db.select().from(schema.settings).where(eq(schema.settings.key, key)).get();
      if (exists) this.db.update(schema.settings).set({ value }).where(eq(schema.settings.key, key)).run();
      else this.db.insert(schema.settings).values({ key, value }).run();
    }
  }
}
