// Assets & font registry (spec 4.7, D-12). Bundled fonts are registered on first start.
import { eq } from "drizzle-orm";
import { FontFormatError, parseFontMeta, sniffFormat, splitFontCollection, type FontRegistryEntry } from "@tagwerk/render";
import { loadBundledFonts } from "@tagwerk/render/node";
import type { BlobStore } from "../../blobs.ts";
import { schema, type Db } from "../../db/index.ts";
import { AppError } from "../../lib/errors.ts";
import { nowIso } from "../../lib/ids.ts";

export const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

function isSfnt(b: Uint8Array) {
  const t = String.fromCharCode(...b.subarray(0, 4));
  return t === "OTTO" || t === "true" || t === "ttcf" || t === "wOFF" || t === "wOF2" || (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0);
}

/** Pixel size from the PNG/JPEG/WebP header (null when unknown). */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50) return { width: d.getUint32(16), height: d.getUint32(20) };
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) return null;
      const m = b[o + 1]!;
      const len = d.getUint16(o + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
        return { width: d.getUint16(o + 7), height: d.getUint16(o + 5) };
      o += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && String.fromCharCode(...b.subarray(8, 12)) === "WEBP") {
    const chunk = String.fromCharCode(...b.subarray(12, 16));
    if (chunk === "VP8X") return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    if (chunk === "VP8 ") return { width: d.getUint16(26, true) & 0x3fff, height: d.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L") {
      const v = d.getUint32(21, true);
      return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

export class AssetService {
  private db: Db;
  private blobs: BlobStore;
  private fontCache: FontRegistryEntry[] | null = null;
  constructor(db: Db, blobs: BlobStore) {
    this.db = db;
    this.blobs = blobs;
  }

  async registerBundledFonts() {
    const { entries, bytes } = await loadBundledFonts();
    for (const e of entries) {
      const id = this.blobs.put(bytes.get(e.assetId)!);
      if (id !== e.assetId) throw new Error("asset id mismatch");
      if (!this.db.select().from(schema.assets).where(eq(schema.assets.id, id)).get()) {
        this.db
          .insert(schema.assets)
          .values({
            id,
            kind: "font",
            mime: "font/ttf",
            sizeBytes: bytes.get(id)!.length,
            createdAt: nowIso(),
          })
          .run();
      }
      if (!this.db.select().from(schema.fonts).where(eq(schema.fonts.assetId, id)).get()) {
        this.db
          .insert(schema.fonts)
          .values({
            assetId: id,
            family: e.family,
            familyLower: e.family.toLowerCase(),
            weight: e.weight,
            style: e.style,
            source: "bundled",
            licenseNote: "SIL Open Font License 1.1",
          })
          .run();
      }
    }
    this.fontCache = null;
  }

  fonts(): FontRegistryEntry[] {
    if (!this.fontCache) {
      this.fontCache = this.db
        .select()
        .from(schema.fonts)
        .all()
        .map((f) => ({
          assetId: f.assetId,
          family: f.family,
          weight: f.weight,
          style: f.style,
          postscriptName: f.postscriptName ?? undefined,
          source: f.source,
        }));
    }
    return this.fontCache;
  }

  get(id: string) {
    return this.db.select().from(schema.assets).where(eq(schema.assets.id, id)).get();
  }

  /** Upload (spec 6.3 `POST /assets`): image (PNG/JPEG/WebP) or font (TTF/OTF; a TTC becomes one asset per face). */
  upload(
    bytes: Uint8Array,
    createdBy: string | null,
    opts: { licenseNote?: string } = {},
  ): { assetId: string; kind: "font" | "image"; font?: FontRegistryEntry[] } {
    if (bytes.length > MAX_ASSET_BYTES) throw new AppError(413, "payload_too_large", "Datei zu groß (max. 20 MB)");
    if (isSfnt(bytes)) {
      let entries: FontRegistryEntry[];
      try {
        entries = splitFontCollection(bytes).map((face) => this.putFont(face, createdBy, opts.licenseNote));
      } catch (e) {
        if (e instanceof FontFormatError) throw new AppError(422, "unsupported_font", e.message);
        throw e;
      }
      return { assetId: entries[0]!.assetId, kind: "font", font: entries };
    }
    const mime = sniffFormat(bytes);
    if (!mime || !IMAGE_MIMES.has(mime))
      throw new AppError(415, "unsupported_media_type", "Nur PNG, JPEG, WebP oder Schriften (TTF/OTF/TTC)");
    return { assetId: this.putImage(bytes, mime, createdBy, imageSize(bytes) ?? undefined), kind: "image" };
  }

  /** Registers one sfnt face (idempotent: same bytes → same asset and entry). */
  putFont(bytes: Uint8Array, createdBy: string | null, licenseNote?: string): FontRegistryEntry {
    const meta = parseFontMeta(bytes);
    const id = this.blobs.put(bytes);
    if (!this.get(id))
      this.db
        .insert(schema.assets)
        .values({
          id,
          kind: "font",
          mime: meta.format === "opentype" ? "font/otf" : "font/ttf",
          sizeBytes: bytes.length,
          createdBy,
          createdAt: nowIso(),
        })
        .run();
    if (!this.db.select().from(schema.fonts).where(eq(schema.fonts.assetId, id)).get())
      this.db
        .insert(schema.fonts)
        .values({
          assetId: id,
          family: meta.family,
          familyLower: meta.family.toLowerCase(),
          weight: meta.weight,
          style: meta.style,
          postscriptName: meta.postscriptName ?? null,
          source: "uploaded",
          licenseNote: licenseNote ?? null,
        })
        .run();
    this.fontCache = null;
    return this.fonts().find((f) => f.assetId === id)!;
  }

  putImage(
    bytes: Uint8Array,
    mime: string,
    createdBy: string | null,
    dims?: { width: number; height: number },
  ): string {
    const id = this.blobs.put(bytes);
    if (!this.get(id)) {
      this.db
        .insert(schema.assets)
        .values({
          id,
          kind: "image",
          mime,
          sizeBytes: bytes.length,
          width: dims?.width ?? null,
          height: dims?.height ?? null,
          createdBy,
          createdAt: nowIso(),
        })
        .run();
    }
    return id;
  }
}
