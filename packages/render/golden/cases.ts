// Golden documents (spec 13.1). Each case renders bit-exactly at 203 and 300 dpi in every environment.
import { EXAMPLE_INVENTORY, QUICK_FORMATS, sampleData, type Span, type FrameNode, type LabelDocument, type LabelNode, type ResolvedSize, type Symbology } from "@tagwerk/label-format";

export interface GoldenCase {
  name: string;
  doc: LabelDocument;
  data?: Record<string, unknown>;
  /** override of the resolved size (default: design size) */
  size?: ResolvedSize;
  calibration?: { offsetXMm: number; offsetYMm: number };
  outputRotation?: 0 | 90 | 180 | 270;
  /** expected barcode content (checked with zxing) */
  decode?: { format: string; text: string };
  /** diagnostics that must be present */
  expectCodes?: string[];
  images?: Record<string, "gradient" | "checker">;
}

const W = 50;
const H = 25;

function d(children: LabelNode[], root: Partial<FrameNode> = {}, extra: Partial<LabelDocument> = {}): LabelDocument {
  return {
    format: "tagwerk.label/1",
    size: { mode: "fixed", widthMm: W, heightMm: H },
    fields: [],
    pages: [{ id: "p1", root: { id: "root", type: "frame", padding: 1.5, layout: { mode: "flow", direction: "column", align: "stretch" }, children, ...root } }],
    ...extra,
  };
}
const abs = (children: LabelNode[]) => d(children, { layout: { mode: "absolute" } });
const grow = { grow: 1, shrink: 1, basis: 0 } as const;
const t = (id: string, content: string | Span[], extra: Partial<Extract<LabelNode, { type: "text" }>> = {}): LabelNode => ({ id, type: "text", content, flex: grow, ...extra });

const barcode = (name: string, symbology: Symbology, value: string, format: string, text = value, extra: Partial<Extract<LabelNode, { type: "barcode" }>> = {}): GoldenCase => ({
  name,
  doc: d([{ id: "b", type: "barcode", symbology, value, flex: grow, ...extra }], { padding: 1 }, symbology === "pdf417" ? { size: { mode: "fixed", widthMm: 60, heightMm: 25 } } : {}),
  decode: { format, text },
});

const image = (name: string, dither: "threshold" | "floyd-steinberg" | "atkinson" | "ordered", extra: Partial<Extract<LabelNode, { type: "image" }>> = {}): GoldenCase => ({
  name,
  doc: d([{ id: "img", type: "image", source: { assetId: "img:gradient" }, dither, flex: grow, ...extra }]),
  images: { "img:gradient": "gradient" },
});

const LONG = "Dies ist ein ziemlich langer Text, der umbrochen und verkleinert werden muss";

export const CASES: GoldenCase[] = [
  { name: "text-basic", doc: d([t("a", "Hallo Welt", { fit: { mode: "none" }, style: { sizeMm: 5 } })]) },
  { name: "text-shrink", doc: d([t("a", LONG, { style: { sizeMm: 8 } })]) },
  { name: "text-grow", doc: d([t("a", "Groß", { style: { sizeMm: 2 }, fit: { mode: "grow", maxSizeMm: 40 }, alignH: "center" })]) },
  { name: "text-both", doc: d([t("a", "Mehl\n2026", { fit: { mode: "both" }, alignH: "center" })]) },
  { name: "text-overflow-ellipsis", doc: d([t("a", LONG + " " + LONG, { style: { sizeMm: 4 }, fit: { mode: "none" } })]), expectCodes: ["text_overflow"] },
  { name: "text-overflow-clip", doc: d([t("a", LONG + " " + LONG, { style: { sizeMm: 4 }, fit: { mode: "none" }, overflow: "clip" })]), expectCodes: ["text_overflow"] },
  { name: "text-maxlines", doc: d([t("a", LONG, { style: { sizeMm: 6 }, maxLines: 2, fit: { mode: "shrink", minSizeMm: 3 } })]) },
  { name: "text-wrap-char", doc: d([t("a", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", { wrap: "char", style: { sizeMm: 5 }, fit: { mode: "none" } })]) },
  { name: "text-wrap-none-center", doc: d([t("a", "Eine Zeile", { wrap: "none", alignH: "center", style: { sizeMm: 5 }, fit: { mode: "shrink" } })]) },
  { name: "text-align-right-bottom", doc: d([t("a", "rechts\nunten", { alignH: "right", alignV: "bottom", style: { sizeMm: 4 }, fit: { mode: "none" } })]) },
  { name: "text-justify", doc: d([t("a", LONG, { alignH: "justify", alignV: "top", style: { sizeMm: 3 }, fit: { mode: "none" } })]) },
  {
    name: "text-spans",
    doc: d([t("a", [{ text: "fett ", bold: true }, { text: "kursiv ", italic: true }, { text: "unterstrichen ", underline: true }, { text: "GROSS", scale: 1.6 }], { style: { sizeMm: 3.5 }, fit: { mode: "none" } })]),
  },
  { name: "text-transform-spacing", doc: d([t("a", "gesperrt", { style: { transform: "uppercase", letterSpacingMm: 1, sizeMm: 5 }, fit: { mode: "none" }, alignH: "center" })]) },
  { name: "text-unicode-symbols", doc: d([t("a", "Ärger über Öl – ½ € ✓ ★ ⚠ →", { style: { sizeMm: 4 }, fit: { mode: "shrink" } })]) },
  { name: "text-emoji", doc: d([t("a", "Kaffee ☕ 🙂 🔧", { style: { sizeMm: 5 }, fit: { mode: "shrink" } })]) },
  { name: "text-mono", doc: d([t("a", "INV-00423\n0O1lI", { style: { font: { family: "JetBrains Mono", weight: 700 }, sizeMm: 5 }, fit: { mode: "none" } })]) },
  { name: "text-invert", doc: d([t("a", "INVERS", { invert: true, alignH: "center", fit: { mode: "both" } })]) },
  { name: "text-small", doc: d([t("a", "winzig", { style: { sizeMm: 1 }, fit: { mode: "none" } })]), expectCodes: ["text_small"] },
  { name: "text-font-missing", doc: d([t("a", "Fallback", { style: { font: { family: "Comic Nope" }, sizeMm: 5 }, fit: { mode: "none" } })]), expectCodes: ["font_missing"] },
  { name: "frame-border-radius", doc: d([t("a", "Rahmen", { alignH: "center" })], { border: { widthMm: 0.5, radiusMm: 3 } }) },
  { name: "frame-border-dashed-sides", doc: d([t("a", "Seiten", { alignH: "center" })], { border: { widthMm: 0.4, dash: [1, 0.7], sides: ["top", "bottom"] } }) },
  { name: "frame-fill-black", doc: d([{ id: "f", type: "frame", fill: "black", flex: grow, padding: 1, layout: { mode: "flow", direction: "column" }, children: [t("a", "weiß?", { invert: true })] }]) },
  {
    name: "flow-row-space-between",
    doc: d(
      ["A", "B", "C"].map((x, i): LabelNode => ({ id: `s${i}`, type: "shape", shape: "rect", fill: "black", flex: { basis: 8 } })),
      { layout: { mode: "flow", direction: "row", justify: "space-between", align: "center" } },
    ),
  },
  {
    name: "flow-wrap-gap",
    doc: d(
      Array.from({ length: 9 }, (_, i): LabelNode => ({ id: `s${i}`, type: "shape", shape: "ellipse", stroke: { widthMm: 0.3 }, flex: { basis: 9, minHeight: 9, shrink: 0 } })),
      { layout: { mode: "flow", direction: "row", wrap: true, gap: 1 } },
    ),
  },
  {
    name: "flow-dividers",
    doc: d([t("a", "Eins"), t("b", "Zwei"), t("c", "Drei")], { layout: { mode: "flow", direction: "row", gap: 2, dividers: { widthMm: 0.3, insetMm: 1 } } }),
  },
  {
    name: "absolute-anchors",
    doc: abs([
      { id: "tl", type: "shape", shape: "rect", fill: "black", box: { x: 0, y: 0, width: 5, height: 5 } },
      { id: "br", type: "shape", shape: "rect", fill: "black", box: { x: 0, y: 0, width: 5, height: 5, anchorX: "right", anchorY: "bottom" } },
      { id: "c", type: "shape", shape: "ellipse", fill: "black", box: { x: 0, y: 0, width: "20%", height: "40%", anchorX: "center", anchorY: "middle" } },
      { id: "t", type: "text", content: "50%", box: { x: "50%", y: 1, width: "45%", height: 6 }, fit: { mode: "none" }, style: { sizeMm: 3 } },
    ]),
  },
  {
    name: "absolute-rotation-free",
    doc: abs([{ id: "t", type: "text", content: "schräg", rotation: 15, box: { x: 5, y: 5, width: 35, height: 10 }, alignH: "center", fit: { mode: "both" } }]),
  },
  {
    name: "flow-rotation-90",
    doc: d([{ id: "r", type: "text", content: "Hoch", rotation: 90, flex: { basis: 8, shrink: 0 }, fit: { mode: "both" } }, t("a", "Quer")], { layout: { mode: "flow", direction: "row", gap: 1 } }),
  },
  {
    name: "flow-rotation-180-270",
    doc: d([t("a", "180°", { rotation: 180 }), { id: "b", type: "text", content: "270°", rotation: 270, flex: grow }], { layout: { mode: "flow", direction: "row", gap: 1 } }),
  },
  {
    name: "shapes",
    doc: d(
      [
        { id: "a", type: "shape", shape: "rect", fill: "black", radiusMm: 2, flex: grow },
        { id: "b", type: "shape", shape: "rect", stroke: { widthMm: 0.5, dash: [1, 0.5] }, flex: grow },
        { id: "c", type: "shape", shape: "ellipse", fill: "black", flex: grow },
        { id: "e", type: "shape", shape: "ellipse", stroke: { widthMm: 0.8 }, flex: grow },
      ],
      { layout: { mode: "flow", direction: "row", gap: 1 } },
    ),
  },
  {
    name: "lines",
    doc: abs([
      { id: "h", type: "line", direction: "horizontal", widthMm: 0.3, box: { x: 0, y: 0, width: "100%", height: "30%" } },
      { id: "v", type: "line", direction: "vertical", widthMm: 0.5, dash: [1, 1], box: { x: 0, y: 0, width: "30%", height: "100%" } },
      { id: "dd", type: "line", direction: "diagonal-down", widthMm: 0.3, box: { x: "35%", y: "35%", width: "30%", height: "60%" } },
      { id: "du", type: "line", direction: "diagonal-up", widthMm: 0.6, cap: "round", box: { x: "70%", y: "35%", width: "25%", height: "60%" } },
    ]),
  },
  {
    name: "path-star",
    doc: d(
      [
        { id: "s", type: "path", d: "M50 0 L61 35 L98 35 L68 57 L79 91 L50 70 L21 91 L32 57 L2 35 L39 35 Z", viewBox: [0, 0, 100, 100], fill: "black", flex: grow },
        { id: "o", type: "path", d: "M10 10 H90 V90 H10 Z M30 30 V70 H70 V30 Z", viewBox: [0, 0, 100, 100], fill: "black", fillRule: "evenodd", flex: grow },
        { id: "k", type: "path", d: "M10 50 C 30 0, 70 100, 90 50", viewBox: [0, 0, 100, 100], stroke: { widthMm: 0.5 }, flex: grow },
      ],
      { layout: { mode: "flow", direction: "row", gap: 1 } },
    ),
  },
  {
    name: "table-all",
    doc: d([
      {
        id: "tb",
        type: "table",
        flex: grow,
        columns: [{ weight: 2, header: "Teil" }, { weight: 1, header: "Menge", alignH: "right" }],
        rows: [["Schraube M4", "12"], ["Mutter M4", "30"], ["Scheibe", "5"]],
        borders: "all",
        style: { sizeMm: 3 },
      },
    ]),
  },
  {
    name: "table-binding-horizontal",
    doc: {
      ...d([{ id: "tb", type: "table", flex: grow, columns: [{ weight: 1 }, { weight: 1, alignH: "center" }, { weight: 1, alignH: "right" }], rows: { binding: "{{rows}}" }, borders: "horizontal", style: { sizeMm: 5 } }]),
      fields: [{ key: "rows", label: "Zeilen", type: "rows", required: false }],
    },
    data: { rows: [["a", "b", "c"], ["1", "2", "3"], ["x", "y", "z"], ["7", "8", "9"], ["!", "?", "#"]] },
  },
  barcode("barcode-qr-m", "qr", "https://tagwerk.example/INV-00423", "QRCode"),
  barcode("barcode-qr-h", "qr", "Hallo Tagwerk", "QRCode", "Hallo Tagwerk", { ecc: "H" }),
  barcode("barcode-datamatrix", "datamatrix", "DM-12345", "DataMatrix"),
  barcode("barcode-code128", "code128", "ABC-12345", "Code128"),
  barcode("barcode-gs1-128", "gs1-128", "(01)09521234543213", "Code128", "(01)09521234543213"),
  barcode("barcode-ean13", "ean13", "400638133393", "EAN13", "4006381333931"),
  barcode("barcode-ean8", "ean8", "9638507", "EAN8", "96385074"),
  barcode("barcode-upca", "upca", "03600029145", "UPCA", "0036000291452"),
  barcode("barcode-code39", "code39", "TAGWERK-39", "Code39"),
  barcode("barcode-pdf417", "pdf417", "PDF417 Tagwerk", "PDF417"),
  barcode("barcode-aztec", "aztec", "Aztec Tagwerk", "Aztec"),
  {
    name: "barcode-module-too-small",
    doc: d([{ id: "b", type: "barcode", symbology: "qr", value: "x".repeat(120), minModuleDots: 3, flex: { basis: 8, shrink: 0 }, alignH: "left" }, t("a", "klein")], { layout: { mode: "flow", direction: "row" } }),
    expectCodes: ["barcode_module_too_small"],
  },
  { name: "barcode-invalid", doc: d([{ id: "b", type: "barcode", symbology: "ean13", value: "4006381333932", flex: grow }]), expectCodes: ["barcode_invalid_value"] },
  { name: "barcode-code128-no-text", doc: d([{ id: "b", type: "barcode", symbology: "code128", value: "NOTEXT", humanReadable: false, flex: grow }]), decode: { format: "Code128", text: "NOTEXT" } },
  image("image-threshold", "threshold"),
  image("image-floyd-steinberg", "floyd-steinberg"),
  image("image-atkinson", "atkinson"),
  image("image-ordered", "ordered"),
  image("image-cover-invert", "atkinson", { fit: "cover", invertImage: true, brightness: 20, contrast: 30 }),
  { name: "image-checker-fill", doc: d([{ id: "img", type: "image", source: { assetId: "img:checker" }, fit: "fill", dither: "threshold", flex: grow }]), images: { "img:checker": "checker" } },
  {
    name: "bindings-filters",
    doc: {
      ...d([t("a", '{{name|upper}} · {{n|pad(5, "0")}}\n{{d|date("dddd, DD. MMMM YYYY")}}\n{{price|number(2)|suffix(" €")}} · {{copy.index}}/{{copy.count}} {{missing|default("–")}}', { style: { sizeMm: 3 }, fit: { mode: "shrink" } })]),
      fields: [
        { key: "name", label: "N", type: "text", required: false },
        { key: "n", label: "n", type: "integer", required: false },
        { key: "d", label: "d", type: "date", required: false },
        { key: "price", label: "p", type: "number", required: false },
        { key: "missing", label: "m", type: "text", required: false },
      ],
    },
    data: { name: "Gewürz", n: 42, d: "2026-12-05", price: 1234.5 },
  },
  {
    name: "conditions-breakpoint-small",
    doc: { ...EXAMPLE_INVENTORY, size: { mode: "fixed", widthMm: 40, heightMm: 15 } },
    data: sampleData(EXAMPLE_INVENTORY),
  },
  {
    name: "conditions-field",
    doc: {
      ...d([t("a", "immer"), { id: "b", type: "text", content: "nur wenn express", flex: grow, visibleWhen: { field: "express", op: "truthy" } }, { id: "c", type: "text", content: "nie", flex: grow, visibleWhen: { field: "express", op: "eq", value: false } }]),
      fields: [{ key: "express", label: "Express", type: "boolean", required: false }],
    },
    data: { express: true },
  },
  {
    name: "cable-flag",
    doc: {
      ...d([{ id: "cf", type: "cableFlag", cableDiameterMm: 5, wrapGuides: true, flex: grow, face: { id: "f", type: "frame", layout: { mode: "flow", direction: "row" }, children: [t("x", "LAN 1", { alignH: "center" })] } }], { padding: 0 }),
      size: { mode: "fixed", widthMm: 70, heightMm: 12 },
    },
  },
  { name: "cable-flag-too-short", doc: { ...d([{ id: "cf", type: "cableFlag", cableDiameterMm: 12, flex: grow, face: { id: "f", type: "frame", layout: { mode: "flow", direction: "row" }, children: [t("x", "X")] } }], { padding: 0 }), size: { mode: "fixed", widthMm: 45, heightMm: 12 } }, expectCodes: ["cable_flag_too_short"] },
  {
    name: "size-fit",
    doc: d([t("a", "Einpassen", { alignH: "center" })], { border: { widthMm: 0.4 } }),
    size: { layoutWidthMm: 50, layoutHeightMm: 25, rotation: 0, scale: 0.8, offsetMm: { x: 0, y: 5 }, outputWidthMm: 40, outputHeightMm: 30 },
  },
  {
    name: "size-fill-rot90",
    doc: d([t("a", "Gedreht", { alignH: "center" })], { border: { widthMm: 0.4 } }),
    size: { layoutWidthMm: 50, layoutHeightMm: 25, rotation: 90, scale: 1, offsetMm: { x: 0, y: 0 }, outputWidthMm: 25, outputHeightMm: 50 },
  },
  {
    name: "calibration-output-rotation",
    doc: d([t("a", "Kalibriert", { alignH: "center" })], { border: { widthMm: 0.4 } }),
    calibration: { offsetXMm: 1, offsetYMm: -0.5 },
    outputRotation: 90,
  },
  {
    name: "inventory-62x29",
    doc: EXAMPLE_INVENTORY,
    data: sampleData(EXAMPLE_INVENTORY),
    size: { layoutWidthMm: 62, layoutHeightMm: 29, rotation: 0, scale: 1, offsetMm: { x: 0, y: 0 }, outputWidthMm: 62, outputHeightMm: 29 },
  },
  { name: "inventory-50x25", doc: EXAMPLE_INVENTORY, data: sampleData(EXAMPLE_INVENTORY), decode: { format: "QRCode", text: "INV-00423" } },
  ...QUICK_FORMATS.filter((q) => q.id !== "qf-image").map((q): GoldenCase => ({ name: q.id, doc: q.document, data: sampleData(q.document) })),
  { name: "qf-image", doc: QUICK_FORMATS.find((q) => q.id === "qf-image")!.document, data: { image: { assetId: "img:gradient" } }, images: { "img:gradient": "gradient" } },
];
