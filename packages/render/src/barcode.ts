// Barcode encoding via bwip-js raw output (spec 4.5).
import bwip from "bwip-js/generic";
import type { BarcodeNode, Symbology } from "@tagwerk/label-format";

export type Encoded =
  | { kind: "2d"; cols: number; rows: number; rowHeight: number; pixs: number[]; text: string }
  | { kind: "1d"; modules: number; runs: number[]; text: string };

export class BarcodeValueError extends Error {}

const BCID: Record<Symbology, string> = {
  qr: "qrcode",
  datamatrix: "datamatrix",
  code128: "code128",
  "gs1-128": "gs1-128",
  ean13: "ean13",
  ean8: "ean8",
  upca: "upca",
  code39: "code39",
  pdf417: "pdf417",
  aztec: "azteccode",
};

export const DEFAULT_QUIET_ZONE: Record<Symbology, number> = {
  qr: 2,
  datamatrix: 1,
  aztec: 0,
  pdf417: 2,
  code128: 10,
  "gs1-128": 10,
  code39: 10,
  ean13: 9,
  ean8: 9,
  upca: 9,
};

function gtinCheckDigit(digits: string): number {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

/** Validates/normalises a value (spec 4.5); returns the full value incl. check digit. */
export function normalizeValue(sym: Symbology, value: string): string {
  const gtin = (lens: [number, number], name: string) => {
    if (!/^\d+$/.test(value)) throw new BarcodeValueError(`${name}: nur Ziffern erlaubt`);
    if (value.length === lens[0]) return value + gtinCheckDigit(value);
    if (value.length === lens[1]) {
      if (gtinCheckDigit(value.slice(0, -1)) !== Number(value.at(-1))) throw new BarcodeValueError(`${name}: Prüfziffer falsch`);
      return value;
    }
    throw new BarcodeValueError(`${name}: ${lens[0]} oder ${lens[1]} Ziffern erwartet`);
  };
  switch (sym) {
    case "ean13":
      return gtin([12, 13], "EAN-13");
    case "ean8":
      return gtin([7, 8], "EAN-8");
    case "upca":
      return gtin([11, 12], "UPC-A");
    case "code39":
      if (!/^[0-9A-Z \-.$/+%]+$/.test(value)) throw new BarcodeValueError("Code39: ungültige Zeichen (erlaubt: 0-9 A-Z - . $ / + % Leerzeichen)");
      return value;
    case "gs1-128":
      if (!/^(\(\d{2,4}\)[^()]+)+$/.test(value)) throw new BarcodeValueError("GS1-128: AI-Syntax (01)… erwartet");
      return value;
    default:
      return value;
  }
}

const cache = new Map<string, Encoded>();

export function encodeBarcode(node: Pick<BarcodeNode, "symbology" | "ecc">, rawValue: string): Encoded {
  const key = `${node.symbology}|${node.ecc ?? ""}|${rawValue}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const value = normalizeValue(node.symbology, rawValue);
  const opts: Record<string, unknown> = { bcid: BCID[node.symbology], text: value };
  if (node.symbology === "qr") opts.eclevel = node.ecc ?? "M";
  if (node.symbology === "gs1-128") opts.parse = false;
  let raw: { pixs?: number[]; pixx?: number; pixy?: number; sbs?: number[] }[];
  try {
    raw = (bwip as unknown as { raw(o: object): typeof raw }).raw(opts);
  } catch (e) {
    throw new BarcodeValueError(String((e as Error).message ?? e).replace(/^bwipp\.\w+#\d+:\s*/, ""));
  }
  const r = raw[0]!;
  let enc: Encoded;
  if (r.pixs) {
    // pixs holds the distinct module rows; pixy is the height in modules (pdf417: rows × row multiplier)
    const cols = r.pixx!;
    const rows = Math.round(r.pixs.length / cols);
    enc = { kind: "2d", cols, rows, rowHeight: Math.max(1, Math.round(r.pixy! / rows)), pixs: Array.from(r.pixs), text: value };
  } else {
    const runs = Array.from(r.sbs ?? []).map((n) => Math.round(n));
    enc = { kind: "1d", modules: runs.reduce((a, b) => a + b, 0), runs, text: displayText(node.symbology, value) };
  }
  if (cache.size > 2000) cache.clear();
  cache.set(key, enc);
  return enc;
}

function displayText(sym: Symbology, value: string): string {
  if (sym === "gs1-128") return value;
  return value;
}

export function isSquare(sym: Symbology): boolean {
  return sym === "qr" || sym === "datamatrix" || sym === "aztec";
}
