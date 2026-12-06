// Printers (spec 5.2, 7.5 discovery, 8.2/8.3). Online-state comes from the node gateway.
import { randomUUID } from "node:crypto";
import { and, asc, eq, ne } from "drizzle-orm";
import type { AttachedPrinter, Capabilities, Payload, PrinterStatus } from "@tagwerk/protocol";
import { schema, type Db } from "../../db/index.ts";
import { AppError, conflict, notFound } from "../../lib/errors.ts";
import { newId, nowIso } from "../../lib/ids.ts";
import type { EventBus } from "../events/bus.ts";
import type { MediaService } from "../media/service.ts";
import { slugify } from "../templates/service.ts";

export type PrinterRow = typeof schema.printers.$inferSelect;

export interface PrinterDto {
  id: string;
  name: string;
  location: string | null;
  driver: string;
  model: string;
  serial: string | null;
  nodeId: string | null;
  adopted: boolean;
  enabled: boolean;
  paused: boolean;
  isDefault: boolean;
  online: boolean;
  status: PrinterStatus;
  statusAt: string | null;
  capabilities: Capabilities;
  detectedCapabilities: Record<string, unknown>;
  settingsSchema: Record<string, unknown>;
  actions: unknown[];
  observedSettings: Record<string, unknown> | null;
  calibrationOffsetXMm: number;
  calibrationOffsetYMm: number;
  outputRotation: number;
  autoRotateDirection: PrinterRow["autoRotateDirection"];
  capabilityOverrides: Record<string, unknown> | null;
  maxLabelsPerJob: number | null;
  mismatchPolicy: PrinterRow["mismatchPolicy"];
  connection: Record<string, unknown> | null;
  nodeConflict: string | null;
  loadedRoll: null | {
    id: string;
    label: string;
    remainingQuantity: number;
    initialQuantity: number;
    warnThreshold: number;
    profile: {
      id: string;
      name: string;
      widthMm: number;
      lengthMm: number | null;
      sensing: string;
      material: string;
    };
  };
  hardwareCounter: number | null;
  /** system printer share (spec 9.8) */
  ipp: {
    enabled: boolean;
    slug: string;
    access: PrinterRow["ippAccess"];
    defaultPolicy: string;
    dither: string;
    uuid: string;
    /** queue URI, null while the IPP server is not running */
    uri: string | null;
  };
}

const UNKNOWN_STATUS: PrinterStatus = { state: "unknown", conditions: [] };

/** spec 7.5: `driver:serial`, or `driver:connection-address` without serial. */
export function identityKeyOf(d: { driver: string; serial?: string | null; connection: unknown }): string {
  return `${d.driver}:${d.serial ?? connectionAddress(d.connection as Record<string, unknown>)}`;
}

export function connectionAddress(c: Record<string, unknown>): string {
  switch (c.kind) {
    case "usb":
      return `usb:${c.vendorId}:${c.productId}${c.serial ? `:${c.serial}` : ""}`;
    case "tcp":
      return `tcp:${c.host}:${c.port}`;
    case "virtual":
      return `virtual:${c.name}`;
    default:
      return `${c.kind}:${(c.path ?? c.address) as string}`;
  }
}

export class PrinterService {
  private db: Db;
  private bus: EventBus;
  private media: MediaService;
  /** set by the node gateway */
  isNodeOnline: (nodeId: string) => boolean = () => false;
  /** id of a second node that reports the same printer (set by the gateway, D-137) */
  nodeConflict: (printerId: string) => string | undefined = () => undefined;
  /** sends printer.attach / detach to a connected node (set by the gateway) */
  onAttachChanged: (printer: PrinterRow) => void = () => {};

  constructor(db: Db, bus: EventBus, media: MediaService) {
    this.db = db;
    this.bus = bus;
    this.media = media;
  }

  get(id: string): PrinterRow | undefined {
    return this.db.select().from(schema.printers).where(eq(schema.printers.id, id)).get();
  }
  require(id: string): PrinterRow {
    const p = this.get(id);
    if (!p || p.deleted) throw notFound("Drucker");
    return p;
  }
  /** by id or IPP slug (spec 6.3 `printer`) */
  find(ref: string): PrinterRow | undefined {
    const p =
      this.get(ref) ?? this.db.select().from(schema.printers).where(eq(schema.printers.ippSlug, ref)).get();
    return p && !p.deleted ? p : undefined;
  }
  list(opts: { includeUnadopted?: boolean } = {}): PrinterRow[] {
    const conds = [eq(schema.printers.deleted, false)];
    if (!opts.includeUnadopted) conds.push(eq(schema.printers.adopted, true));
    return this.db
      .select()
      .from(schema.printers)
      .where(and(...conds))
      .orderBy(asc(schema.printers.name))
      .all();
  }
  defaultPrinter(): PrinterRow | undefined {
    return this.db
      .select()
      .from(schema.printers)
      .where(and(eq(schema.printers.isDefault, true), eq(schema.printers.deleted, false)))
      .get();
  }

  online(p: PrinterRow): boolean {
    if (!p.nodeId || !this.isNodeOnline(p.nodeId)) return false;
    const st = (p.status as PrinterStatus | null)?.state;
    return st !== "offline";
  }

  dto(p: PrinterRow): PrinterDto {
    const roll = p.loadedRollId ? this.media.roll(p.loadedRollId) : undefined;
    const prof = roll ? this.media.profile(roll.profileId) : undefined;
    const online = this.online(p);
    return {
      id: p.id,
      name: p.name,
      location: p.location,
      driver: p.driver,
      model: p.model,
      serial: p.serial,
      nodeId: p.nodeId,
      adopted: p.adopted,
      enabled: p.enabled,
      paused: p.paused,
      isDefault: p.isDefault,
      online,
      status: online ? ((p.status as PrinterStatus) ?? UNKNOWN_STATUS) : { state: "offline", conditions: [] },
      statusAt: p.statusAt,
      capabilities: this.capabilities(p),
      detectedCapabilities: p.capabilities,
      settingsSchema: p.settingsSchema,
      actions: p.actions,
      observedSettings: p.observedSettings ?? null,
      calibrationOffsetXMm: p.calibrationOffsetXMm,
      calibrationOffsetYMm: p.calibrationOffsetYMm,
      outputRotation: p.outputRotation,
      autoRotateDirection: p.autoRotateDirection,
      capabilityOverrides: p.capabilityOverrides ?? null,
      maxLabelsPerJob: p.maxLabelsPerJob,
      mismatchPolicy: p.mismatchPolicy,
      connection: p.connection ?? null,
      nodeConflict: this.nodeConflict(p.id) ?? null,
      loadedRoll:
        roll && prof
          ? {
              id: roll.id,
              label: roll.label,
              remainingQuantity: roll.remainingQuantity,
              initialQuantity: roll.initialQuantity,
              warnThreshold: roll.warnThreshold,
              profile: {
                id: prof.id,
                name: prof.name,
                widthMm: prof.widthMm,
                lengthMm: prof.lengthMm,
                sensing: prof.sensing,
                material: prof.material,
              },
            }
          : null,
      hardwareCounter: p.hardwareCounter,
      ipp: {
        enabled: p.ippEnabled,
        slug: p.ippSlug,
        access: p.ippAccess,
        defaultPolicy: p.ippDefaultPolicy,
        dither: p.ippDither,
        uuid: p.ippUuid,
        uri: this.ippUri ? this.ippUri(p.ippSlug) : null,
      },
    };
  }

  /** set by the IPP server once it listens (queue URI for the Studio, spec 9.8) */
  ippUri: ((slug: string) => string) | null = null;

  capabilities(p: PrinterRow): Capabilities {
    return {
      ...(p.capabilities as unknown as Capabilities),
      ...((p.capabilityOverrides ?? {}) as Partial<Capabilities>),
    };
  }

  emitUpdated(id: string) {
    const p = this.get(id);
    if (p) this.bus.emit("printer.updated", this.dto(p) as unknown as Record<string, unknown>);
  }

  private uniqueSlug(name: string): string {
    const base = slugify(name).slice(0, 40) || "drucker";
    let slug = base;
    for (
      let i = 2;
      this.db.select().from(schema.printers).where(eq(schema.printers.ippSlug, slug)).get();
      i++
    )
      slug = `${base}-${i}`;
    return slug;
  }

  /** Assigns a discovered device to an existing printer (identity_key) or creates an unadopted one (spec 7.5). */
  findByIdentity(identityKey: string): PrinterRow | undefined {
    return this.db.select().from(schema.printers).where(eq(schema.printers.identityKey, identityKey)).get();
  }

  upsertDiscovered(
    nodeId: string,
    nodeKind: "local" | "remote",
    d: Payload<"printer.discovered">,
  ): PrinterRow {
    const identityKey = identityKeyOf(d);
    const existing = this.db
      .select()
      .from(schema.printers)
      .where(eq(schema.printers.identityKey, identityKey))
      .get();
    const now = nowIso();
    if (existing) {
      this.db
        .update(schema.printers)
        .set({
          nodeId,
          nodeLocalId: d.localId,
          model: d.model,
          connection: d.connection as Record<string, unknown>,
          capabilities: d.capabilities as unknown as Record<string, unknown>,
          settingsSchema: d.settingsSchema,
          actions: d.actions,
          updatedAt: now,
        })
        .where(eq(schema.printers.id, existing.id))
        .run();
      return this.get(existing.id)!;
    }
    const isVirtualLocal = d.driver === "virtual" && nodeKind === "local";
    const name = isVirtualLocal ? "Testdrucker" : d.model || d.driver;
    const id = newId("prn");
    const first = !this.db.select().from(schema.printers).where(eq(schema.printers.adopted, true)).get();
    this.db
      .insert(schema.printers)
      .values({
        id,
        name,
        driver: d.driver,
        model: d.model,
        serial: d.serial ?? null,
        identityKey,
        nodeId,
        nodeLocalId: d.localId,
        connection: d.connection as Record<string, unknown>,
        // D-101: the local virtual test printer is adopted automatically (setting "Testdrucker anzeigen")
        adopted: isVirtualLocal,
        isDefault: isVirtualLocal && first,
        capabilities: d.capabilities as unknown as Record<string, unknown>,
        settingsSchema: d.settingsSchema,
        actions: d.actions,
        status: UNKNOWN_STATUS as unknown as Record<string, unknown>,
        ippSlug: this.uniqueSlug(name),
        ippUuid: randomUUID(),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    if (isVirtualLocal) this.loadTestRoll(id);
    return this.get(id)!;
  }

  /** D-101: the test printer gets a 50×25 test roll so the ledger/roll flow is visible from the first print. */
  private loadTestRoll(printerId: string) {
    this.media.seedDefaults();
    const prof = this.media.profiles().find((p) => p.widthMm === 50 && p.lengthMm === 25);
    if (!prof) return;
    this.media.loadRoll(printerId, {
      newRoll: { profileId: prof.id, label: "Testrolle", quantity: 1000, warnThreshold: 50 },
    });
  }

  /** Manually created printer (e.g. TCP) on a node (spec 6.3 POST /printers). */
  createManual(input: { nodeId: string; driver: string; connection: Record<string, unknown>; name: string }) {
    const identityKey = `${input.driver}:${connectionAddress(input.connection)}`;
    if (this.db.select().from(schema.printers).where(eq(schema.printers.identityKey, identityKey)).get())
      throw new AppError(409, "printer_exists", "Drucker existiert bereits");
    const id = newId("prn");
    const now = nowIso();
    this.db
      .insert(schema.printers)
      .values({
        id,
        name: input.name,
        driver: input.driver,
        identityKey,
        nodeId: input.nodeId,
        connection: input.connection,
        adopted: true,
        capabilities: {
          dpi: 203,
          printWidthDots: 832,
          accepts: ["raster"],
          mediaAlignment: "left",
          thermalTransfer: false,
          cutter: false,
          peeler: false,
          deviceConfirmation: false,
          statusQuery: false,
          odometer: false,
          battery: false,
        },
        settingsSchema: {},
        status: UNKNOWN_STATUS as unknown as Record<string, unknown>,
        ippSlug: this.uniqueSlug(input.name),
        ippUuid: randomUUID(),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const p = this.get(id)!;
    this.onAttachChanged(p);
    return p;
  }

  adopt(id: string, patch: { name?: string; location?: string | null } = {}) {
    this.require(id);
    this.db
      .update(schema.printers)
      .set({
        adopted: true,
        ...(patch.name ? { name: patch.name } : {}),
        ...(patch.location !== undefined ? { location: patch.location } : {}),
        updatedAt: nowIso(),
      })
      .where(eq(schema.printers.id, id))
      .run();
    if (!this.defaultPrinter()) this.setDefault(id);
    const row = this.get(id)!;
    this.onAttachChanged(row);
    this.emitUpdated(id);
    return row;
  }

  patch(
    id: string,
    patch: Partial<
      Pick<
        PrinterRow,
        | "name"
        | "location"
        | "calibrationOffsetXMm"
        | "calibrationOffsetYMm"
        | "outputRotation"
        | "maxLabelsPerJob"
        | "mismatchPolicy"
        | "enabled"
        | "autoRotateDirection"
        | "capabilityOverrides"
        | "jobSettings"
        | "continuousDefaultLengthMm"
        | "ippEnabled"
        | "ippSlug"
        | "ippAccess"
        | "ippDefaultPolicy"
        | "ippDither"
      >
    > & { isDefault?: boolean },
  ) {
    this.require(id);
    const { isDefault, ...rest } = patch;
    if (rest.ippSlug !== undefined) {
      const other = this.db.select().from(schema.printers).where(eq(schema.printers.ippSlug, rest.ippSlug)).get();
      if (other && other.id !== id) throw conflict("slug_taken", `Slug "${rest.ippSlug}" ist bereits vergeben`);
    }
    if (Object.keys(rest).length)
      this.db
        .update(schema.printers)
        .set({ ...rest, updatedAt: nowIso() })
        .where(eq(schema.printers.id, id))
        .run();
    if (isDefault) this.setDefault(id);
    if (rest.capabilityOverrides !== undefined) this.onAttachChanged(this.get(id)!);
    this.emitUpdated(id);
    return this.get(id)!;
  }

  setDefault(id: string) {
    this.db.transaction((tx) => {
      tx.update(schema.printers).set({ isDefault: false }).where(ne(schema.printers.id, id)).run();
      tx.update(schema.printers).set({ isDefault: true }).where(eq(schema.printers.id, id)).run();
    });
  }

  setPaused(id: string, paused: boolean) {
    this.require(id);
    this.db
      .update(schema.printers)
      .set({ paused, updatedAt: nowIso() })
      .where(eq(schema.printers.id, id))
      .run();
    this.emitUpdated(id);
  }

  remove(id: string) {
    this.require(id);
    this.db
      .update(schema.printers)
      .set({ deleted: true, enabled: false, isDefault: false, updatedAt: nowIso() })
      .where(eq(schema.printers.id, id))
      .run();
    this.onAttachChanged(this.get(id)!);
    this.emitUpdated(id);
  }

  updateStatus(id: string, status: PrinterStatus, at: string) {
    const p = this.get(id);
    if (!p) return;
    this.db
      .update(schema.printers)
      .set({
        status: status as unknown as Record<string, unknown>,
        statusAt: at,
        ...(status.odometer?.labels !== undefined ? { hardwareCounter: status.odometer.labels } : {}),
      })
      .where(eq(schema.printers.id, id))
      .run();
    const prev = (p.status as PrinterStatus | null) ?? UNKNOWN_STATUS;
    if (prev.state !== status.state || JSON.stringify(prev.conditions) !== JSON.stringify(status.conditions))
      this.emitUpdated(id);
  }

  updateCapabilities(id: string, c: Payload<"printer.capabilities">) {
    this.db
      .update(schema.printers)
      .set({
        capabilities: c.capabilities as unknown as Record<string, unknown>,
        settingsSchema: c.settingsSchema,
        actions: c.actions,
        updatedAt: nowIso(),
      })
      .where(eq(schema.printers.id, id))
      .run();
    this.emitUpdated(id);
  }

  setObservedSettings(id: string, values: Record<string, unknown>, at: string) {
    this.db
      .update(schema.printers)
      .set({ observedSettings: values, observedSettingsAt: at })
      .where(eq(schema.printers.id, id))
      .run();
  }

  /** printers a node should serve (welcome.printers) */
  attachedFor(nodeId: string): AttachedPrinter[] {
    return this.db
      .select()
      .from(schema.printers)
      .where(
        and(
          eq(schema.printers.nodeId, nodeId),
          eq(schema.printers.adopted, true),
          eq(schema.printers.deleted, false),
        ),
      )
      .all()
      .map((p) => this.attached(p));
  }

  attached(p: PrinterRow): AttachedPrinter {
    return {
      printerId: p.id,
      driver: p.driver,
      ...(p.nodeLocalId ? { localId: p.nodeLocalId } : {}),
      connection: (p.connection ?? { kind: "virtual", name: p.id }) as AttachedPrinter["connection"],
      ...(p.capabilityOverrides
        ? { capabilityOverrides: p.capabilityOverrides as AttachedPrinter["capabilityOverrides"] }
        : {}),
    };
  }
}
