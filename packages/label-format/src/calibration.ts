// Calibration pattern (spec 10.6 "Kalibrierung"): mm rulers on all four edges, centre cross, current offset as text.
// Rendered through the normal pipeline, so the printer's current software calibration and output rotation apply:
// the user reads the remaining error and adds it to the offset.
import type { LabelDocument, LabelNode } from "./types.ts";

const r = (n: number) => Math.round(n * 1000) / 1000;

/** SVG path (in mm) with ruler ticks along all edges: 1 mm → 1 mm long, 5 mm → 2 mm, 10 mm → 3.5 mm. */
export function rulerPath(widthMm: number, heightMm: number): string {
  const len = (k: number) => (k % 10 === 0 ? 3.5 : k % 5 === 0 ? 2 : 1);
  const parts: string[] = [];
  for (let k = 0; k <= Math.floor(widthMm); k++) {
    parts.push(`M${r(k)} 0V${len(k)}`, `M${r(k)} ${r(heightMm)}V${r(heightMm - len(k))}`);
  }
  for (let k = 0; k <= Math.floor(heightMm); k++) {
    parts.push(`M0 ${r(k)}H${len(k)}`, `M${r(widthMm)} ${r(k)}H${r(widthMm - len(k))}`);
  }
  const cx = r(widthMm / 2);
  const cy = r(heightMm / 2);
  parts.push(`M${r(cx - 5)} ${cy}H${r(cx + 5)}`, `M${cx} ${r(cy - 5)}V${r(cy + 5)}`);
  return parts.join("");
}

export function calibrationDocument(
  widthMm: number,
  heightMm: number,
  offset: { xMm: number; yMm: number } = { xMm: 0, yMm: 0 },
): LabelDocument {
  const fmt = (n: number) => (n >= 0 ? "+" : "") + n.toFixed(1).replace(".", ",");
  const numbers: LabelNode[] = [];
  // labels at every 10 mm along the top and left edge
  for (let k = 10; k < widthMm - 3; k += 10) {
    numbers.push({
      id: `nx${k}`,
      type: "text",
      content: String(k),
      style: { sizeMm: 1.8 },
      alignH: "center",
      alignV: "top",
      box: { x: k - 3, y: 3.8, width: 6, height: 2.2 },
    });
  }
  for (let k = 10; k < heightMm - 3; k += 10) {
    numbers.push({
      id: `ny${k}`,
      type: "text",
      content: String(k),
      style: { sizeMm: 1.8 },
      alignH: "left",
      alignV: "middle",
      box: { x: 3.8, y: k - 1.1, width: 6, height: 2.2 },
    });
  }
  return {
    format: "tagwerk.label/1",
    meta: { name: "Kalibriermuster" },
    size: { mode: "fixed", widthMm, heightMm },
    orientation: "any",
    fields: [],
    pages: [
      {
        id: "p1",
        root: {
          id: "root",
          type: "frame",
          layout: { mode: "absolute" },
          padding: 0,
          children: [
            {
              id: "rulers",
              type: "path",
              d: rulerPath(widthMm, heightMm),
              viewBox: [0, 0, widthMm, heightMm],
              preserveAspect: false,
              fill: "none",
              stroke: { widthMm: 0.2 },
              box: { x: 0, y: 0, width: widthMm, height: heightMm },
            },
            {
              id: "circle",
              type: "shape",
              shape: "ellipse",
              stroke: { widthMm: 0.2 },
              box: { x: widthMm / 2 - 3, y: heightMm / 2 - 3, width: 6, height: 6 },
            },
            ...numbers,
            {
              id: "info",
              type: "text",
              content: `X ${fmt(offset.xMm)} mm · Y ${fmt(offset.yMm)} mm`,
              style: { sizeMm: 2 },
              alignH: "center",
              alignV: "middle",
              box: { x: 6, y: heightMm / 2 + 4, width: Math.max(widthMm - 12, 10), height: 3 },
            },
          ],
        },
      },
    ],
  };
}
