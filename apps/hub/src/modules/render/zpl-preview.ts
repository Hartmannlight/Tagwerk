// ZPL previews via a self-hosted labelize (spec 4.10, 2.6, D-141).
// TAGWERK_LABELIZE_URL set → every ZPL preview goes there; unset → there are no ZPL previews.
import { AppError } from "../../lib/errors.ts";

export const MAX_PREVIEW_LABELS = 20;
const TIMEOUT_MS = 10_000;

export interface ZplPreviewRequest {
  zpl: string;
  widthMm: number;
  heightMm: number;
  dpi: number;
}

export interface ZplPreviewResult {
  labels: { png: Uint8Array }[];
  truncated: boolean;
}

/** Splits a ZPL stream into label formats (`^XA … ^XZ`); text outside formats is dropped. */
export function splitZplFormats(zpl: string): string[] {
  const out: string[] = [];
  const re = /\^XA[\s\S]*?\^XZ/gi;
  for (const m of zpl.matchAll(re)) out.push(m[0]);
  return out;
}

/** labelize accepts 6, 8, 12 and 24 dots/mm (152, 203, 300, 600 dpi). */
export function dpmmFor(dpi: number): number {
  const dpmm = dpi / 25.4;
  return [6, 8, 12, 24].reduce((a, b) => (Math.abs(b - dpmm) < Math.abs(a - dpmm) ? b : a));
}

export class ZplPreview {
  readonly baseUrl: string | null;
  constructor(baseUrl: string | undefined) {
    this.baseUrl = baseUrl ? baseUrl.replace(/\/+$/, "") : null;
  }

  get available(): boolean {
    return this.baseUrl !== null;
  }

  async render(req: ZplPreviewRequest): Promise<ZplPreviewResult> {
    if (!this.baseUrl)
      throw new AppError(503, "zpl_preview_unavailable", "Keine ZPL-Vorschau konfiguriert (TAGWERK_LABELIZE_URL)");
    const formats = splitZplFormats(req.zpl);
    if (formats.length === 0) throw new AppError(422, "zpl_invalid", "Kein Etikett (^XA … ^XZ) im ZPL");
    const q = new URLSearchParams({
      width: String(req.widthMm),
      height: String(req.heightMm),
      dpmm: String(dpmmFor(req.dpi)),
      output: "png",
    });
    const labels: { png: Uint8Array }[] = [];
    for (const f of formats.slice(0, MAX_PREVIEW_LABELS)) {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}/convert?${q}`, {
          method: "POST",
          headers: { "content-type": "application/zpl" },
          body: f,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        throw new AppError(502, "zpl_preview_failed", `labelize nicht erreichbar: ${(e as Error).message}`);
      }
      if (res.status === 400) {
        const msg = (await res.text()).slice(0, 300);
        throw new AppError(422, "zpl_invalid", `ZPL nicht lesbar: ${msg}`);
      }
      if (!res.ok || !(res.headers.get("content-type") ?? "").startsWith("image/png"))
        throw new AppError(502, "zpl_preview_failed", `labelize antwortet mit ${res.status}`);
      labels.push({ png: new Uint8Array(await res.arrayBuffer()) });
    }
    return { labels, truncated: formats.length > MAX_PREVIEW_LABELS };
  }
}
