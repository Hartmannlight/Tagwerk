// Built-in quick formats (spec 3.9, QP-04). Delivered as templates of kind "quickformat".
import type { FieldDef, FrameNode, LabelDocument, LabelNode } from "./types.ts";

export interface QuickFormat {
  id: string;
  name: { de: string; en: string };
  icon: string;
  /** field that receives the main text input of the quick print screen */
  primaryField: string;
  document: LabelDocument;
}

const SIZE = { mode: "flexible", designWidthMm: 50, designHeightMm: 25 } as const;

function doc(name: string, fields: FieldDef[], root: Omit<FrameNode, "id" | "type"> & { children: LabelNode[] }): LabelDocument {
  return {
    format: "tagwerk.label/1",
    meta: { name },
    size: { ...SIZE },
    orientation: "any",
    fields,
    pages: [{ id: "p1", root: { id: "root", type: "frame", padding: 1.5, ...root } }],
  };
}

const textField = (key: string, label: string, type: FieldDef["type"], required: boolean, sample: unknown, extra: Partial<FieldDef> = {}): FieldDef => ({
  key,
  label,
  type,
  required,
  sample,
  ...extra,
});

const bigText = (id: string, content: string, extra: Partial<Extract<LabelNode, { type: "text" }>> = {}): LabelNode => ({
  id,
  type: "text",
  content,
  style: { sizeMm: 6 },
  fit: { mode: "both", minSizeMm: 1.5, maxSizeMm: 60 },
  alignH: "center",
  alignV: "middle",
  flex: { grow: 1, shrink: 1, basis: 0 },
  ...extra,
});

export const QUICK_FORMATS: QuickFormat[] = [
  {
    id: "qf-text",
    name: { de: "Text", en: "Text" },
    icon: "type",
    primaryField: "text",
    document: doc("Text", [textField("text", "Text", "multiline", false, "Mehl 2026")], {
      layout: { mode: "flow", direction: "column", align: "stretch" },
      children: [bigText("text", "{{text}}")],
    }),
  },
  {
    id: "qf-text-qr",
    name: { de: "Text + QR", en: "Text + QR" },
    icon: "qr-text",
    primaryField: "text",
    document: doc(
      "Text + QR",
      [textField("text", "Text", "multiline", false, "Werkzeugkiste"), textField("qr", "QR-Inhalt", "text", false, "https://example.org")],
      {
        layout: { mode: "flow", direction: "row", gap: 1.5, align: "stretch" },
        children: [
          { id: "qr", type: "barcode", symbology: "qr", value: "{{qr | default(\"\")}}", flex: { aspectRatio: 1, shrink: 0 } },
          bigText("text", "{{text}}", { alignH: "left" }),
        ],
      },
    ),
  },
  {
    id: "qf-qr-caption",
    name: { de: "QR + Text darunter", en: "QR + caption" },
    icon: "qr-caption",
    primaryField: "text",
    document: doc(
      "QR + Text darunter",
      [textField("qr", "QR-Inhalt", "text", false, "https://example.org"), textField("text", "Text", "text", false, "example.org")],
      {
        layout: { mode: "flow", direction: "column", gap: 0.8, align: "center" },
        children: [
          { id: "qr", type: "barcode", symbology: "qr", value: "{{qr}}", flex: { grow: 1, shrink: 1, basis: 0, aspectRatio: 1 } },
          { id: "text", type: "text", content: "{{text}}", style: { sizeMm: 3 }, fit: { mode: "shrink", minSizeMm: 1.5 }, maxLines: 2, alignH: "center", flex: { shrink: 0, alignSelf: "stretch" } },
        ],
      },
    ),
  },
  {
    id: "qf-code",
    name: { de: "Große Zahl/Code", en: "Big number/code" },
    icon: "hash",
    primaryField: "text",
    document: doc("Große Zahl/Code", [textField("text", "Code", "text", false, "A-042")], {
      layout: { mode: "flow", direction: "column", align: "stretch" },
      children: [bigText("text", "{{text}}", { style: { sizeMm: 8, font: { family: "JetBrains Mono", weight: 700 } }, maxLines: 1, wrap: "none" })],
    }),
  },
  {
    id: "qf-date",
    name: { de: "Datum", en: "Date" },
    icon: "calendar",
    primaryField: "note",
    document: doc("Datum", [textField("note", "Notiz", "text", false, "Abgefüllt")], {
      layout: { mode: "flow", direction: "column", gap: 0.5, align: "stretch" },
      children: [
        { id: "note", type: "text", content: "{{note}}", style: { sizeMm: 3.5 }, fit: { mode: "shrink", minSizeMm: 1.5 }, maxLines: 1, alignH: "center", flex: { grow: 0, shrink: 0 } },
        bigText("date", "{{today | date(\"DD.MM.YYYY\")}}", { style: { sizeMm: 8, font: { family: "Inter", weight: 700 } }, maxLines: 1, wrap: "none" }),
      ],
    }),
  },
  {
    id: "qf-two-lines",
    name: { de: "Zwei Zeilen", en: "Two lines" },
    icon: "two-lines",
    primaryField: "title",
    document: doc(
      "Zwei Zeilen",
      [textField("title", "Titel", "text", false, "Gewürze"), textField("subtitle", "Untertitel", "text", false, "Regal 3, oben")],
      {
        layout: { mode: "flow", direction: "column", gap: 0.5, align: "stretch" },
        children: [
          bigText("title", "{{title}}", { style: { sizeMm: 8, font: { family: "Inter", weight: 700 } }, flex: { grow: 65, shrink: 1, basis: 0 }, maxLines: 2 }),
          bigText("subtitle", "{{subtitle}}", { style: { sizeMm: 4 }, flex: { grow: 35, shrink: 1, basis: 0 }, maxLines: 2 }),
        ],
      },
    ),
  },
  {
    id: "qf-image",
    name: { de: "Bild", en: "Image" },
    icon: "image",
    primaryField: "image",
    document: doc("Bild", [textField("image", "Bild", "image", false, undefined)], {
      layout: { mode: "flow", direction: "column", align: "stretch" },
      children: [{ id: "image", type: "image", source: { binding: "{{image}}" }, fit: "contain", alignH: "center", alignV: "middle", flex: { grow: 1, shrink: 1, basis: 0 } }],
    }),
  },
  {
    id: "qf-address",
    name: { de: "Adresse", en: "Address" },
    icon: "mail",
    primaryField: "address",
    document: doc(
      "Adresse",
      [
        textField("sender", "Absender", "text", false, "M. Muster · Hauptstr. 1 · 12345 Stadt"),
        textField("address", "Empfänger", "multiline", false, "Erika Mustermann\nBeispielweg 7\n54321 Musterhausen"),
      ],
      {
        layout: { mode: "flow", direction: "column", gap: 0.6, align: "stretch" },
        children: [
          { id: "sender", type: "text", content: "{{sender}}", style: { sizeMm: 2.2 }, fit: { mode: "shrink", minSizeMm: 1.6 }, maxLines: 1, alignH: "left", flex: { shrink: 0 } },
          { id: "rule", type: "line", direction: "horizontal", widthMm: 0.2, flex: { basis: 0.2, shrink: 0 }, visibleWhen: { field: "sender", op: "notEmpty" } },
          bigText("address", "{{address}}", { style: { sizeMm: 4 }, alignH: "left", alignV: "middle", fit: { mode: "both", minSizeMm: 1.5, maxSizeMm: 6 } }),
        ],
      },
    ),
  },
  {
    id: "qf-cable",
    name: { de: "Kabelfähnchen", en: "Cable flag" },
    icon: "cable",
    primaryField: "text",
    document: {
      ...doc(
        "Kabelfähnchen",
        [
          textField("text", "Text", "multiline", false, "NAS"),
          textField("qr", "QR-Inhalt", "text", false, ""),
          textField("diameter", "Kabeldurchmesser (mm)", "number", false, 6, { default: 6, min: 1, max: 30 }),
        ],
        {
          padding: 0,
          layout: { mode: "flow", direction: "column", align: "stretch" },
          children: [
            {
              id: "flag",
              type: "cableFlag",
              cableDiameterMm: "{{diameter}}",
              flex: { grow: 1, shrink: 1, basis: 0 },
              face: {
                id: "face",
                type: "frame",
                padding: 1,
                layout: { mode: "flow", direction: "row", gap: 1, align: "stretch" },
                children: [
                  { id: "qr", type: "barcode", symbology: "qr", value: "{{qr}}", flex: { aspectRatio: 1, shrink: 0 } },
                  bigText("text", "{{text}}"),
                ],
              },
            },
          ],
        },
      ),
      size: { mode: "flexible", designWidthMm: 60, designHeightMm: 12 },
    },
  },
];

export function getQuickFormat(id: string): QuickFormat | undefined {
  return QUICK_FORMATS.find((q) => q.id === id);
}
