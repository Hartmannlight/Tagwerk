// FontRef resolution (spec 4.7): assetId wins; else exact family (case-insensitive) + style, nearest weight by CSS rules.
import type { FontRef } from "@tagwerk/label-format";
import type { FontRegistryEntry } from "./types.ts";

export const DEFAULT_FONT: FontRef = { family: "Inter", weight: 400 };
export const FALLBACK_CHAIN = ["Noto Sans", "Noto Sans Symbols 2", "Noto Emoji"];

/** CSS font-weight matching (CSS Fonts 4, §5.2). */
export function nearestWeight(available: number[], desired: number): number | undefined {
  if (!available.length) return undefined;
  if (available.includes(desired)) return desired;
  const asc = [...available].sort((a, b) => a - b);
  const below = asc.filter((w) => w < desired).reverse();
  const above = asc.filter((w) => w > desired);
  if (desired >= 400 && desired <= 500) {
    const mid = above.filter((w) => w <= 500);
    if (mid.length) return mid[0];
    if (below.length) return below[0];
    return above[0];
  }
  if (desired < 400) return below[0] ?? above[0];
  return above[0] ?? below[0];
}

export function resolveFontRef(ref: FontRef, entries: FontRegistryEntry[]): FontRegistryEntry | undefined {
  if (ref.assetId) {
    const e = entries.find((x) => x.assetId === ref.assetId);
    if (e) return e;
  }
  const fam = ref.family.toLowerCase();
  const style = ref.style ?? "normal";
  let candidates = entries.filter((e) => e.family.toLowerCase() === fam && e.style === style);
  if (!candidates.length) candidates = entries.filter((e) => e.family.toLowerCase() === fam);
  if (!candidates.length) return undefined;
  const w = nearestWeight(
    [...new Set(candidates.map((c) => c.weight))],
    ref.weight ?? 400,
  );
  return candidates.find((c) => c.weight === w);
}
