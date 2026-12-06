// Fonts in the designer (spec 4.7, DES-03): hub registry, local system fonts via the Local Font Access API, upload of
// used local fonts before saving/printing. Local fonts are pinned by `assetId` (sha256 of the file), so another browser
// without the font renders bit-identically from the uploaded asset.
import { sha256Hex, type FontRef, type LabelDocument } from "@tagwerk/label-format";
import { parseFontMeta, splitFontCollection, type FontRegistryEntry } from "@tagwerk/render";
import { ApiError } from "../lib/api.ts";

interface LocalFontData {
  family: string;
  fullName: string;
  postscriptName: string;
  style: string;
  blob(): Promise<Blob>;
}

declare global {
  interface Window {
    queryLocalFonts?: () => Promise<LocalFontData[]>;
  }
}

export const localFontsSupported = () => typeof window !== "undefined" && typeof window.queryLocalFonts === "function";

/** bytes of local fonts that may not be on the hub yet */
const localBytes = new Map<string, Uint8Array>();

export interface LocalFace {
  family: string;
  style: string;
  postscriptName: string;
  data: LocalFontData;
}

/** Lists local fonts (asks for permission on first use). */
export async function listLocalFonts(): Promise<LocalFace[]> {
  if (!localFontsSupported()) return [];
  const fonts = await window.queryLocalFonts!();
  return fonts.map((f) => ({ family: f.family, style: f.style, postscriptName: f.postscriptName, data: f }));
}

/** Loads one local face → registry entry with content-addressed id; the bytes stay in memory until uploaded. */
export async function loadLocalFace(face: LocalFace): Promise<{ entry: FontRegistryEntry; bytes: Uint8Array }> {
  const all = new Uint8Array(await (await face.data.blob()).arrayBuffer());
  // a TTC face: pick the split face whose PostScript name matches
  const parts = splitFontCollection(all);
  const bytes = parts.find((p) => parseFontMeta(p).postscriptName === face.postscriptName) ?? parts[0]!;
  const meta = parseFontMeta(bytes);
  const entry: FontRegistryEntry = {
    assetId: `sha256:${sha256Hex(bytes)}`,
    family: meta.family,
    weight: meta.weight,
    style: meta.style,
    postscriptName: meta.postscriptName,
    source: "uploaded",
  };
  localBytes.set(entry.assetId, bytes);
  return { entry, bytes };
}

export async function uploadFile(file: Blob, name: string, licenseNote?: string) {
  const form = new FormData();
  if (licenseNote) form.append("licenseNote", licenseNote);
  form.append("file", file, name);
  const res = await fetch("/api/v1/assets", {
    method: "POST",
    body: form,
    credentials: "same-origin",
    headers: { "X-Tagwerk-CSRF": "1", Accept: "application/json" },
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(res.status, data);
  return data as { assetId: string; kind: "font" | "image"; font?: FontRegistryEntry[] };
}

function fontRefs(doc: unknown): FontRef[] {
  const out: FontRef[] = [];
  const visit = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.family === "string" && typeof o.assetId === "string") out.push(o as unknown as FontRef);
    Object.values(o).forEach(visit);
  };
  visit(doc);
  return out;
}

/** Uploads every local font the document pins that the hub does not have yet (HEAD check). Returns uploaded count. */
export async function ensureFontsUploaded(doc: LabelDocument): Promise<number> {
  let n = 0;
  for (const ref of fontRefs(doc)) {
    const bytes = localBytes.get(ref.assetId!);
    if (!bytes) continue;
    const head = await fetch(`/api/v1/assets/${encodeURIComponent(ref.assetId!)}`, { method: "HEAD", credentials: "same-origin" });
    if (head.ok) {
      localBytes.delete(ref.assetId!);
      continue;
    }
    await uploadFile(new Blob([bytes as BlobPart]), `${ref.family}.ttf`, "Lokale Systemschrift (Studio)");
    localBytes.delete(ref.assetId!);
    n++;
  }
  return n;
}

export function hasPendingLocalFonts() {
  return localBytes.size > 0;
}
