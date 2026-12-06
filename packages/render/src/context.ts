// Helpers to build a RenderContext.
import { previewSize, type Builtins, type LabelDocument, type Locale, type ResolvedSize } from "@tagwerk/label-format";
import type { RenderContext } from "./types.ts";

export function previewContext(doc: LabelDocument, opts: { dpi?: number; locale?: Locale; timeZone?: string; builtins?: Partial<Builtins>; size?: ResolvedSize } = {}): RenderContext {
  return {
    size: opts.size ?? previewSize(doc),
    dpi: opts.dpi ?? 300,
    locale: opts.locale ?? "de",
    timeZone: opts.timeZone ?? "Europe/Berlin",
    builtins: { now: "2026-01-01T12:00:00.000Z", ...(opts.builtins ?? {}) },
  };
}
