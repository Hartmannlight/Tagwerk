// Repeat frames over list fields (D-171) and cut lines (D-170): document, data and contract rules.
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  sha256Hex,
  contractHash,
  diffContract,
  fieldsJsonSchema,
  itemEvalContext,
  evaluateTemplate,
  labelDocumentJsonSchema,
  makeEvalContext,
  sampleData,
  validateData,
  validateDocument,
  type FieldDef,
  type LabelDocument,
} from "../src/index.ts";

const PORTS: FieldDef = {
  key: "ports",
  label: "Anschluss",
  type: "list",
  required: true,
  max: 8,
  itemFields: [
    { key: "name", label: "Name", type: "text", required: true },
    { key: "speed", label: "Speed", type: "text", required: false, default: "1G" },
  ],
};

export const repeatDoc = (over: Partial<LabelDocument> = {}): LabelDocument => ({
  format: "tagwerk.label/1",
  meta: { name: "Ports" },
  size: { mode: "fixed", widthMm: 60, heightMm: 12 },
  orientation: "any",
  fields: [{ key: "host", label: "Host", type: "text", required: true }, PORTS],
  pages: [
    {
      id: "p1",
      root: {
        id: "root",
        type: "frame",
        layout: { mode: "flow", direction: "row", gap: 0 },
        padding: 0,
        repeat: { field: "ports" },
        children: [
          {
            id: "cell",
            type: "frame",
            flex: { grow: 1, basis: 0 },
            layout: { mode: "flow", direction: "column" },
            children: [{ id: "t", type: "text", content: "{{host}} {{item.name}} {{repeat.index}}/{{repeat.count}} {{item.speed}}" }],
          },
        ],
      },
    },
  ],
  ...over,
});

const errs = (d: unknown) => validateDocument(d).filter((x) => x.severity === "error");

describe("repeat frames (D-171)", () => {
  it("REP-01 item.* and repeat.* are known inside a repeat frame only", () => {
    expect(errs(repeatDoc())).toEqual([]);
    const outside = repeatDoc();
    const root = outside.pages[0]!.root;
    delete root.repeat;
    expect(errs(outside).map((e) => e.code)).toEqual(["unknown_reference", "unknown_reference", "unknown_reference", "unknown_reference"]);
    const unknown = repeatDoc();
    (unknown.pages[0]!.root.children[0] as any).children[0].content = "{{item.vlan}}";
    expect(errs(unknown).map((e) => e.code)).toEqual(["unknown_reference"]);
  });

  it("REP-01 repeat needs a list field, flow layout, no nesting", () => {
    const d = repeatDoc();
    d.pages[0]!.root.repeat = { field: "host" };
    expect(errs(d).map((e) => e.code)).toContain("repeat_field");
    const nested = repeatDoc();
    (nested.pages[0]!.root.children[0] as any).repeat = { field: "ports" };
    expect(errs(nested).map((e) => e.code)).toContain("repeat_nested");
    const noItems = repeatDoc({ fields: [{ ...PORTS, itemFields: [] }] });
    expect(errs(noItems).map((e) => e.code)).toContain("list_without_fields");
    const deep = repeatDoc({ fields: [{ ...PORTS, itemFields: [{ key: "sub", label: "Sub", type: "list", required: false }] }] });
    expect(errs(deep).map((e) => e.code)).toContain("nested_list");
  });

  it("REP-02 list data is checked per element with an indexed path", () => {
    const doc = repeatDoc();
    expect(validateData(doc, { host: "srv1", ports: [{ name: "eth0" }, { name: "eth1", speed: "10G" }] })).toEqual([]);
    const bad = validateData(doc, { host: "srv1", ports: [{ name: "eth0" }, { speed: "10G" }] });
    expect(bad).toHaveLength(1);
    expect(bad[0]!.field).toBe("ports[1].name");
    expect(bad[0]!.code).toBe("required");
    expect(validateData(doc, { host: "x", ports: [] })[0]!.code).toBe("required");
    expect(validateData(doc, { host: "x", ports: ["eth0"] })[0]!.code).toBe("type");
    expect(validateData(doc, { host: "x", ports: Array.from({ length: 9 }, () => ({ name: "p" })) })[0]!.code).toBe("range");
  });

  it("REP-02 item context: element values, element defaults, index/count, outer fields", () => {
    const outer = makeEvalContext({
      locale: "de",
      timeZone: "Europe/Berlin",
      builtins: { now: "2026-12-07T10:00:00.000Z" },
      fields: repeatDoc().fields,
      data: { host: "srv1" },
      labelWidthMm: 60,
      labelHeightMm: 12,
    });
    const ctx = itemEvalContext(outer, { name: "eth1" }, 2, 3, PORTS.itemFields);
    expect(evaluateTemplate("{{host}} {{item.name}} {{repeat.index}}/{{repeat.count}} {{item.speed}}", ctx)).toBe("srv1 eth1 2/3 1G");
  });

  it("REP-03 contract: element changes count, list → JSON schema array of objects; samples for the designer", () => {
    const a = [PORTS];
    const b = [{ ...PORTS, itemFields: [...PORTS.itemFields!, { key: "vlan", label: "VLAN", type: "integer" as const, required: true }] }];
    expect(contractHash(a)).not.toBe(contractHash(b));
    expect(diffContract(a, b).breaking).toBe(true);
    expect(diffContract(a, b).typeChanged).toEqual(["ports"]);
    // plain fields keep their hash from before lists existed
    expect(contractHash([{ key: "x", label: "X", type: "text", required: true }])).toBe(sha256Hex(canonicalJson([["x", "text", true, null]])));
    const js = fieldsJsonSchema([PORTS]) as any;
    expect(js.properties.ports.type).toBe("array");
    expect(js.properties.ports.maxItems).toBe(8);
    expect(js.properties.ports.items.required).toEqual(["name"]);
    expect(sampleData(repeatDoc()).ports).toEqual([
      { name: "Name 1", speed: "1G" },
      { name: "Name 2", speed: "1G" },
    ]);
    expect(JSON.stringify(labelDocumentJsonSchema())).toContain("itemFields");
  });

  it("CUT-01 role cut is a valid line property", () => {
    const d = repeatDoc();
    (d.pages[0]!.root.children[0] as any).children.push({ id: "c", type: "line", direction: "vertical", widthMm: 0.2, role: "cut", flex: { basis: 0.2 } });
    expect(errs(d)).toEqual([]);
    (d.pages[0]!.root.children[0] as any).children[1].role = "fold";
    expect(errs(d).length).toBeGreaterThan(0);
  });
});
