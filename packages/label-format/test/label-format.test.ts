import { describe, expect, it } from "vitest";
import {
  EXAMPLE_INVENTORY,
  QUICK_FORMATS,
  contractHash,
  diffContract,
  evaluateTemplate,
  labelDocumentJsonSchema,
  makeEvalContext,
  parseTemplate,
  resolveSize,
  validateData,
  validateDocument,
  evaluateCondition,
  checkTemplate,
  type DataScope,
  type LabelDocument,
} from "../src/index.ts";

const scope = (data: Record<string, unknown> = {}, extra: Partial<DataScope> = {}): DataScope => ({
  locale: "de",
  timeZone: "Europe/Berlin",
  builtins: { now: "2026-12-05T22:30:00.000Z", copy: { index: 2, count: 3 }, record: { index: 1, count: 1 }, counter: { box: "BOX-0042" }, job: { id: "AB12CD34" }, user: { name: "Anna" } },
  fields: [
    { key: "name", label: "Name", type: "text", required: true },
    { key: "price", label: "Preis", type: "number", required: false },
    { key: "flag", label: "Flag", type: "boolean", required: false },
    { key: "d", label: "Datum", type: "date", required: false },
    { key: "opt", label: "Optional", type: "text", required: false, default: "std" },
  ],
  data,
  labelWidthMm: 50,
  labelHeightMm: 25,
  ...extra,
});
const ev = (tpl: string, data: Record<string, unknown> = {}, extra: Partial<DataScope> = {}) => evaluateTemplate(tpl, makeEvalContext(scope(data, extra)));

describe("schema", () => {
  it("3.10 example validates without diagnostics", () => {
    expect(validateDocument(EXAMPLE_INVENTORY)).toEqual([]);
  });
  it("all quick formats validate (QP-04)", () => {
    for (const q of QUICK_FORMATS) expect(validateDocument(q.document), q.id).toEqual([]);
  });
  it("rejects unknown properties but keeps x-* extensions", () => {
    const d = structuredClone(EXAMPLE_INVENTORY) as unknown as Record<string, unknown>;
    d["x-editor"] = { zoom: 2 };
    expect(validateDocument(d)).toEqual([]);
    d["bogus"] = 1;
    const diags = validateDocument(d);
    expect(diags.some((x) => x.code === "unknown_property")).toBe(true);
  });
  it("reports node id for nested schema errors", () => {
    const d = structuredClone(EXAMPLE_INVENTORY);
    (d.pages[0]!.root.children[0] as unknown as Record<string, unknown>).symbology = "nope";
    const diags = validateDocument(d);
    expect(diags[0]!.severity).toBe("error");
    expect(diags[0]!.nodeId).toBe("qr");
  });
  it("mm values allow at most 3 decimals", () => {
    const d = structuredClone(EXAMPLE_INVENTORY);
    d.pages[0]!.root.padding = 1.2345;
    expect(validateDocument(d).length).toBeGreaterThan(0);
  });
  it("detects duplicate ids, placement mismatch and unknown references", () => {
    const d: LabelDocument = {
      format: "tagwerk.label/1",
      size: { mode: "fixed", widthMm: 50, heightMm: 25 },
      fields: [],
      pages: [
        {
          id: "p1",
          root: {
            id: "root",
            type: "frame",
            layout: { mode: "absolute" },
            children: [
              { id: "a", type: "text", content: "{{missing}}" },
              { id: "a", type: "text", content: "x", box: { x: 0, y: 0, width: 10, height: 5 } },
            ],
          },
        },
      ],
    };
    const codes = validateDocument(d).map((x) => x.code);
    expect(codes).toContain("duplicate_id");
    expect(codes).toContain("box_required");
    expect(codes).toContain("unknown_reference");
  });
  it("limits node count to 500", () => {
    const children = Array.from({ length: 501 }, (_, i) => ({ id: `n${i}`, type: "text" as const, content: "x" }));
    const d: LabelDocument = { format: "tagwerk.label/1", size: { mode: "fixed", widthMm: 50, heightMm: 25 }, fields: [], pages: [{ id: "p", root: { id: "r", type: "frame", layout: { mode: "flow", direction: "column" }, children } }] };
    expect(validateDocument(d).map((x) => x.code)).toContain("too_many_nodes");
  });
  it("exports JSON schema", () => {
    const js = labelDocumentJsonSchema();
    expect(JSON.stringify(js)).toContain("tagwerk.label/1");
  });
});

describe("bindings (3.5)", () => {
  it("parses grammar with filters and escapes", () => {
    const segs = parseTemplate('a \\{{b}} {{ name | truncate(5, "…") | upper }}!');
    expect(segs).toEqual([
      { kind: "literal", text: "a {{b}} " },
      { kind: "expr", expr: { path: ["name"], filters: [{ name: "truncate", args: [5, "…"] }, { name: "upper", args: [] }], source: 'name | truncate(5, "…") | upper' } },
      { kind: "literal", text: "!" },
    ]);
  });
  it("syntax errors are diagnostics", () => {
    expect(checkTemplate("{{ name ", new Set(["name"]))[0]!.code).toBe("binding_syntax");
    expect(checkTemplate("{{ name | nope }}", new Set(["name"]))[0]!.code).toBe("unknown_filter");
    expect(checkTemplate("{{ copy.foo }}", new Set())[0]!.code).toBe("unknown_reference");
    expect(checkTemplate("{{ counter.box }}", new Set())).toEqual([]);
  });
  it("text filters", () => {
    expect(ev("{{name|upper}}", { name: "straße" })).toBe("STRASSE");
    expect(ev("{{name|lower}}", { name: "ÄB" })).toBe("äb");
    expect(ev("{{name|title}}", { name: "hallo welt-weit" })).toBe("Hallo Welt-Weit");
    expect(ev("[{{name|trim}}]", { name: "  x  " })).toBe("[x]");
  });
  it("default, prefix, suffix", () => {
    expect(ev('{{name|default("leer")}}')).toBe("leer");
    expect(ev('{{name|prefix("Nr. ")}}', { name: "" })).toBe("");
    expect(ev('{{name|prefix("Nr. ")|suffix("!")}}', { name: "5" })).toBe("Nr. 5!");
  });
  it("truncate/pad/slice work on graphemes", () => {
    expect(ev("{{name|truncate(3)}}", { name: "👍🏽ab" + "cd" })).toBe("👍🏽ab");
    expect(ev('{{name|truncate(4, "…")}}', { name: "abcdef" })).toBe("abc…");
    expect(ev('{{name|pad(5, "0")}}', { name: "42" })).toBe("00042");
    expect(ev("{{name|pad(4)}}", { name: "ab" })).toBe("  ab");
    expect(ev("{{name|slice(1, 3)}}", { name: "äöüß" })).toBe("öü");
    expect(ev("{{name|slice(2)}}", { name: "abcd" })).toBe("cd");
  });
  it("replace and json", () => {
    expect(ev('{{name|replace("a", "o")}}', { name: "banana" })).toBe("bonono");
    expect(ev("{{name|json}}", { name: 'a"b' })).toBe('"a\\"b"');
  });
  it("date filter with tokens, locale and time zone", () => {
    expect(ev('{{d|date("DD.MM.YYYY")}}', { d: "2026-03-01" })).toBe("01.03.2026");
    expect(ev('{{d|date("dddd, D. MMMM YY")}}', { d: "2026-03-01" })).toBe("Sonntag, 1. März 26");
    expect(ev('{{d|date("ddd MMM M")}}', { d: "2026-03-01" }, { locale: "en" })).toBe("Sun Mar 3");
    // 22:30Z on Dec 5 is 23:30 in Berlin
    expect(ev('{{now|date("YYYY-MM-DD HH:mm:ss H")}}')).toBe("2026-12-05 23:30:00 23");
    expect(ev("{{now}}")).toBe("2026-12-05 23:30");
    expect(ev("{{today}}", {}, { timeZone: "Asia/Tokyo" })).toBe("2026-12-06");
  });
  it("number filter is locale-formatted", () => {
    expect(ev("{{price|number(2)}}", { price: 1234.5 })).toBe("1.234,50");
    expect(ev("{{price|number(1)}}", { price: -0.04 })).toBe("0,0");
    expect(ev("{{price|number(0)}}", { price: 1234567 }, { locale: "en" })).toBe("1,234,567");
    expect(ev("{{price}}", { price: 1234.5 })).toBe("1234.5");
  });
  it("booleans, builtins, defaults, missing optional fields", () => {
    expect(ev("{{flag}}", { flag: true })).toBe("ja");
    expect(ev("{{flag}}", { flag: false }, { locale: "en" })).toBe("no");
    expect(ev("{{copy.index}}/{{copy.count}} {{counter.box}} {{job.id}} {{user.name}}")).toBe("2/3 BOX-0042 AB12CD34 Anna");
    expect(ev("[{{price}}]")).toBe("[]");
    expect(ev("{{opt}}")).toBe("std");
  });
});

describe("conditions (3.4)", () => {
  it("evaluates field and size conditions", () => {
    const s = scope({ name: "x", flag: false });
    expect(evaluateCondition({ field: "name", op: "notEmpty" }, s)).toBe(true);
    expect(evaluateCondition({ field: "price", op: "empty" }, s)).toBe(true);
    expect(evaluateCondition({ field: "flag", op: "truthy" }, s)).toBe(false);
    expect(evaluateCondition({ field: "name", op: "eq", value: "x" }, s)).toBe(true);
    expect(evaluateCondition({ field: "copy.index", op: "eq", value: 2 }, s)).toBe(true);
    expect(evaluateCondition({ labelHeightMm: { min: 20 } }, s)).toBe(true);
    expect(evaluateCondition({ all: [{ labelWidthMm: { max: 40 } }, { not: { field: "name", op: "empty" } }] }, s)).toBe(false);
    expect(evaluateCondition({ any: [{ labelWidthMm: { max: 40 } }, { field: "name", op: "neq", value: "y" }] }, s)).toBe(true);
  });
});

describe("data validation (3.6)", () => {
  it("returns per-field codes", () => {
    const doc = {
      fields: [
        { key: "a", label: "A", type: "text", required: true },
        { key: "b", label: "B", type: "text", required: false, pattern: "^[A-Z]{3}$" },
        { key: "c", label: "C", type: "integer", required: false, min: 1, max: 5 },
        { key: "d", label: "D", type: "enum", required: false, options: [{ value: "x", label: "X" }] },
        { key: "e", label: "E", type: "text", required: false, maxLength: 2 },
        { key: "f", label: "F", type: "number", required: false },
      ],
    } as Pick<LabelDocument, "fields">;
    const codes = validateData(doc, { b: "abc", c: 9, d: "y", e: "long", f: "nan" }).map((x) => `${x.field}:${x.code}`);
    expect(codes).toEqual(["a:required", "b:pattern", "c:range", "d:option", "e:length", "f:type"]);
    expect(validateData(doc, { a: "x", b: "ABC", c: "3", d: "x", e: "ab", f: "1,5" })).toEqual([]);
  });
  it("3.10 pattern rejects invalid inventory id", () => {
    expect(validateData(EXAMPLE_INVENTORY, { name: "x", id: "inv 1" }).map((x) => x.code)).toEqual(["pattern"]);
  });
});

describe("contract hash (TPL-03)", () => {
  it("is order independent and detects breaking changes", () => {
    const f = EXAMPLE_INVENTORY.fields;
    expect(contractHash(f)).toBe(contractHash([...f].reverse()));
    expect(contractHash(f)).toMatch(/^[0-9a-f]{64}$/);
    const changedLabel = f.map((x) => ({ ...x, label: x.label + "!" }));
    expect(contractHash(changedLabel)).toBe(contractHash(f));
    const d = diffContract(f, [...f.slice(0, 2), { key: "extra", label: "E", type: "text", required: true }]);
    expect(d).toMatchObject({ changed: true, added: ["extra"], removed: ["place"], breaking: true, newlyRequired: ["extra"] });
  });
});

describe("size resolution (3.8)", () => {
  const fixed = (w: number, h: number): LabelDocument => ({ ...EXAMPLE_INVENTORY, size: { mode: "fixed", widthMm: w, heightMm: h } });
  const table: [string, LabelDocument, { widthMm: number; lengthMm: number | null }, "hold" | "fit" | "fill" | "ignore", unknown][] = [
    ["fixed exact", fixed(50, 25), { widthMm: 50, lengthMm: 25 }, "hold", { ok: true, size: { rotation: 0, scale: 1, outputWidthMm: 50, outputHeightMm: 25 } }],
    ["fixed within tolerance", fixed(50.4, 25), { widthMm: 50, lengthMm: 25.3 }, "hold", { ok: true, size: { rotation: 0, layoutWidthMm: 50.4 } }],
    ["fixed rotated", fixed(25, 50), { widthMm: 50, lengthMm: 25 }, "hold", { ok: true, size: { rotation: 90, layoutWidthMm: 25, layoutHeightMm: 50, outputWidthMm: 50, outputHeightMm: 25 } }],
    ["fixed mismatch hold", fixed(50, 25), { widthMm: 40, lengthMm: 30 }, "hold", { ok: false, reason: "media_mismatch" }],
    ["fixed mismatch fit", fixed(50, 25), { widthMm: 40, lengthMm: 30 }, "fit", { ok: true, size: { rotation: 0, scale: 0.8, offsetMm: { x: 0, y: 5 } } }],
    ["fixed mismatch fill", fixed(50, 25), { widthMm: 40, lengthMm: 30 }, "fill", { ok: true, size: { rotation: 0, scale: 1.2, offsetMm: { x: -10, y: 0 } } }],
    ["fixed mismatch ignore", fixed(50, 25), { widthMm: 40, lengthMm: 30 }, "ignore", { ok: true, size: { rotation: 0, scale: 1, outputWidthMm: 40, outputHeightMm: 30 } }],
    ["fixed endless", fixed(50, 25), { widthMm: 50, lengthMm: null }, "hold", { ok: true, size: { rotation: 0, outputHeightMm: 25 } }],
    ["flex landscape on portrait media", EXAMPLE_INVENTORY, { widthMm: 25, lengthMm: 50 }, "hold", { ok: true, size: { rotation: 90, layoutWidthMm: 50, layoutHeightMm: 25, outputWidthMm: 25, outputHeightMm: 50 } }],
    ["flex follows media", EXAMPLE_INVENTORY, { widthMm: 62, lengthMm: 29 }, "hold", { ok: true, size: { rotation: 0, layoutWidthMm: 62, layoutHeightMm: 29 } }],
    ["flex below minHeight", EXAMPLE_INVENTORY, { widthMm: 40, lengthMm: 10 }, "hold", { ok: false, reason: "media_mismatch" }],
    ["flex below minHeight fit", EXAMPLE_INVENTORY, { widthMm: 40, lengthMm: 10 }, "fit", { ok: true, size: { layoutWidthMm: 40, layoutHeightMm: 12 } }],
    ["flex endless", EXAMPLE_INVENTORY, { widthMm: 50, lengthMm: null }, "hold", { ok: true, size: { layoutWidthMm: 50, layoutHeightMm: 25 } }],
  ];
  for (const [name, doc, media, policy, expected] of table) {
    it(name, () => expect(resolveSize(doc, media, policy)).toMatchObject(expected as object));
  }
  it("autoLength on endless media", () => {
    const d: LabelDocument = { ...EXAMPLE_INVENTORY, size: { mode: "flexible", designWidthMm: 50, designHeightMm: 25, autoLength: { minMm: 10, maxMm: 200 } } };
    expect(resolveSize(d, { widthMm: 50, lengthMm: null }, "hold")).toMatchObject({ ok: true, size: { autoLength: { minMm: 10, maxMm: 200 } } });
  });
});
