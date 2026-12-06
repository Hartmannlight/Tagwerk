import type { LabelDocument } from "./types.ts";

/** Spec 3.10 – inventory label, size independent. */
export const EXAMPLE_INVENTORY: LabelDocument = {
  format: "tagwerk.label/1",
  meta: { name: "Inventar" },
  size: { mode: "flexible", designWidthMm: 50, designHeightMm: 25, minHeightMm: 12 },
  orientation: "landscape",
  fields: [
    { key: "name", label: "Bezeichnung", type: "text", required: true, sample: "Akkuschrauber" },
    { key: "id", label: "Inventar-Nr.", type: "text", required: true, pattern: "^[A-Z0-9-]{3,20}$", sample: "INV-00423" },
    { key: "place", label: "Ort", type: "text", required: false, sample: "Keller / Regal 2" },
  ],
  pages: [
    {
      id: "p1",
      root: {
        id: "root",
        type: "frame",
        padding: 1.5,
        layout: { mode: "flow", direction: "row", gap: 1.5, align: "stretch" },
        children: [
          { id: "qr", type: "barcode", symbology: "qr", value: "{{id}}", flex: { aspectRatio: 1 } },
          {
            id: "col",
            type: "frame",
            flex: { grow: 1, shrink: 1, basis: 0 },
            layout: { mode: "flow", direction: "column", gap: 0.5 },
            children: [
              {
                id: "t",
                type: "text",
                content: "{{name}}",
                flex: { grow: 1 },
                style: { font: { family: "Inter", weight: 700 }, sizeMm: 6 },
                fit: { mode: "both", minSizeMm: 2, maxSizeMm: 9 },
                maxLines: 2,
              },
              { id: "i", type: "text", content: "{{id}}", style: { font: { family: "JetBrains Mono" }, sizeMm: 2.8 }, fit: { mode: "none" } },
              { id: "o", type: "text", content: "{{place}}", style: { sizeMm: 2.4 }, visibleWhen: { labelHeightMm: { min: 20 } } },
            ],
          },
        ],
      },
    },
  ],
};
