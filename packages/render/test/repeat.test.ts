// Repeat frames (D-171): children drawn once per list element inside the frame's flow layout.
import { beforeAll, describe, expect, it } from "vitest";
import type { LabelDocument } from "@tagwerk/label-format";
import type { RenderEngine } from "../src/engine.ts";
import { createNodeEngine } from "../src/node.ts";

let engine: RenderEngine;
beforeAll(async () => {
  engine = (await createNodeEngine({ load: async () => new Uint8Array() })).engine;
});

const doc: LabelDocument = {
  format: "tagwerk.label/1",
  meta: { name: "Ports" },
  size: { mode: "fixed", widthMm: 60, heightMm: 12 },
  orientation: "any",
  fields: [
    { key: "host", label: "Host", type: "text", required: true },
    { key: "ports", label: "Port", type: "list", required: true, itemFields: [{ key: "name", label: "Name", type: "text", required: true }] },
  ],
  pages: [
    {
      id: "p1",
      root: {
        id: "root",
        type: "frame",
        padding: 0,
        layout: { mode: "flow", direction: "row", gap: 0, dividers: { widthMm: 0.2 } },
        repeat: { field: "ports", max: 3 },
        children: [
          {
            id: "cell",
            type: "frame",
            flex: { grow: 1, basis: 0 },
            layout: { mode: "flow", direction: "column" },
            children: [{ id: "t", type: "text", content: "{{host}}:{{item.name}} {{repeat.index}}/{{repeat.count}}", style: { sizeMm: 2.5 }, fit: { mode: "none" } }],
          },
        ],
      },
    },
  ],
};

const ctx = {
  size: { layoutWidthMm: 60, layoutHeightMm: 12, rotation: 0 as const, scale: 1, offsetMm: { x: 0, y: 0 }, outputWidthMm: 60, outputHeightMm: 12 },
  dpi: 203,
  locale: "de" as const,
  timeZone: "Europe/Berlin",
  builtins: { now: "2026-01-01T12:00:00.000Z", copy: { index: 1, count: 1 }, record: { index: 1, count: 1 }, job: { id: "T" }, user: { name: "t" } },
};

describe("repeat frames (D-171)", () => {
  it("REP-02 one cell per element, side by side, evaluated in the element's context", () => {
    const r = engine.renderMono(doc, { host: "srv1", ports: [{ name: "eth0" }, { name: "eth1" }] }, ctx);
    expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const texts = r.layout.nodes.filter((n) => n.resolvedText !== undefined && n.visible);
    expect(texts.map((n) => [n.nodeId, n.resolvedText])).toEqual([
      ["t", "srv1:eth0 1/2"],
      ["2~t", "srv1:eth1 2/2"],
    ]);
    const cells = r.layout.nodes.filter((n) => n.nodeId === "cell" || n.nodeId === "2~cell");
    expect(cells.map((c) => c.widthMm)).toEqual([30, 30]);
    expect(cells[1]!.xMm).toBeCloseTo(30, 1);
  });

  it("REP-02 max limits the elements with a warning; an empty list draws nothing", () => {
    const four = engine.renderMono(doc, { host: "h", ports: [1, 2, 3, 4].map((i) => ({ name: `p${i}` })) }, ctx);
    expect(four.diagnostics.find((d) => d.code === "repeat_truncated")?.details).toEqual({ drawn: 3, total: 4 });
    expect(four.layout.nodes.filter((n) => /^(\d~)?cell$/.test(n.nodeId) && n.visible)).toHaveLength(3);
    const none = engine.renderMono(doc, { host: "h", ports: [] }, ctx);
    expect(none.layout.nodes.filter((n) => n.visible && n.nodeId !== "root")).toEqual([]);
  });
});
