// Pipeline step 1 (spec 4.3): expand components and cable flags into plain frames.
import { evaluateTemplate, type EvalContext } from "./bindings.ts";
import type { CableFlagNode, ComponentNode, Diagnostic, FrameNode, LabelDocument, LabelNode } from "./types.ts";

export type ComponentResolver = (componentId: string, version: number) => LabelDocument | undefined;

export interface ExpandOptions {
  components?: ComponentResolver;
  evalCtx?: EvalContext;
  /** default wrap axis when cableFlag.axis is unset: the longer side of the label */
  labelWidthMm: number;
  labelHeightMm: number;
}

export function prefixIds<N extends LabelNode>(node: N, prefix: string): N {
  const clone = structuredClone(node) as LabelNode;
  const walk = (n: LabelNode) => {
    n.id = prefix + n.id;
    if (n.type === "frame") n.children.forEach(walk);
    if (n.type === "cableFlag") walk(n.face);
  };
  walk(clone);
  return clone as N;
}

/** Rewrites bindings in a component subtree according to fieldMap ({{title}} → {{name}}). */
function mapComponentFields(root: FrameNode, fieldMap: Record<string, string>): FrameNode {
  const map = (s: string) =>
    s.replace(/(?<!\\)\{\{\s*([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}\}/g, (m, key: string, rest: string) => {
      const target = fieldMap[key];
      if (target === undefined) return m;
      const inner = /^\{\{\s*(.*?)\s*\}\}$/.exec(target.trim());
      // Only a plain single expression can take further filters; else substitute literally.
      if (inner && !inner[1]!.includes("{{")) return `{{${inner[1]}${rest}}}`;
      return target;
    });
  const walk = (n: LabelNode) => {
    switch (n.type) {
      case "text":
        if (typeof n.content === "string") n.content = map(n.content);
        else n.content = n.content.map((s) => ({ ...s, text: map(s.text) }));
        break;
      case "barcode":
        n.value = map(n.value);
        break;
      case "image":
        if ("binding" in n.source) n.source = { binding: map(n.source.binding) };
        break;
      case "table":
        if (Array.isArray(n.rows)) n.rows = n.rows.map((r) => r.map(map));
        else n.rows = { binding: map(n.rows.binding) };
        break;
      case "frame":
        n.children.forEach(walk);
        break;
      case "cableFlag":
        walk(n.face);
        break;
    }
  };
  walk(root);
  return root;
}

function expandComponent(n: ComponentNode, opts: ExpandOptions, diags: Diagnostic[], stack: string[]): LabelNode {
  const key = `${n.componentId}@${n.version}`;
  const placeholder: FrameNode = { id: n.id, type: "frame", layout: { mode: "flow", direction: "column" }, children: [], flex: n.flex, box: n.box, rotation: n.rotation, visibleWhen: n.visibleWhen, invert: n.invert };
  if (stack.includes(key)) {
    diags.push({ severity: "error", code: "component_cycle", message: `Zyklische Komponente ${key}`, nodeId: n.id });
    return placeholder;
  }
  const comp = opts.components?.(n.componentId, n.version);
  if (!comp) {
    diags.push({ severity: "error", code: "component_missing", message: `Komponente ${key} nicht gefunden`, nodeId: n.id });
    return placeholder;
  }
  let root = structuredClone(comp.pages[0]!.root);
  if (n.fieldMap) root = mapComponentFields(root, n.fieldMap);
  root = prefixIds(root, `${n.id}/`);
  root.id = n.id;
  root.flex = n.flex;
  root.box = n.box;
  root.rotation = n.rotation;
  root.visibleWhen = n.visibleWhen;
  root.invert = n.invert ?? root.invert;
  return expandNode(root, opts, diags, [...stack, key]);
}

function cableDiameter(n: CableFlagNode, opts: ExpandOptions): number {
  if (typeof n.cableDiameterMm === "number") return n.cableDiameterMm;
  if (!opts.evalCtx) return NaN;
  const v = evaluateTemplate(n.cableDiameterMm, opts.evalCtx).replace(",", ".");
  return Number(v);
}

/**
 * Cable flag expansion (spec 3.3.7): along `axis` the length L splits into face A, the wrap area (π·d + allowance,
 * centred) and face B (a copy rotated by faceBRotation). Implemented as a flow frame so Yoga distributes L exactly.
 */
function expandCableFlag(n: CableFlagNode, opts: ExpandOptions, diags: Diagnostic[], stack: string[]): FrameNode {
  const d = cableDiameter(n, opts);
  const axis = n.axis ?? (opts.labelWidthMm >= opts.labelHeightMm ? "horizontal" : "vertical");
  const wrap = Number.isFinite(d) && d > 0 ? Math.PI * d + (n.wrapAllowanceMm ?? 1.0) : 0;
  if (!(Number.isFinite(d) && d > 0)) {
    diags.push({ severity: "error", code: "cable_flag_invalid_diameter", message: "Kabeldurchmesser muss > 0 sein", nodeId: n.id });
  }
  const faceA = expandNode(structuredClone(n.face), opts, diags, stack) as FrameNode;
  faceA.flex = { grow: 1, shrink: 1, basis: 0 };
  faceA.box = undefined;
  faceA.rotation = 0;
  const faceB = prefixIds(faceA, "b/");
  faceB.flex = { grow: 1, shrink: 1, basis: 0 };
  faceB.rotation = n.faceBRotation ?? 180;
  const wrapNode: FrameNode = {
    id: `${n.id}/wrap`,
    type: "frame",
    layout: { mode: "absolute" },
    flex: { grow: 0, shrink: 0, basis: round3(wrap) },
    children: [],
  };
  if (n.wrapGuides) {
    const dir = axis === "horizontal" ? "vertical" : "horizontal";
    const at = (pos: "0%" | "100%", suffix: string): LabelNode => ({
      id: `${n.id}/guide-${suffix}`,
      type: "line",
      direction: dir,
      widthMm: 0.15,
      dash: [0.6, 0.6],
      box: axis === "horizontal" ? { x: pos, y: 0, width: 0.15, height: "100%", anchorX: pos === "0%" ? "left" : "right" } : { x: 0, y: pos, width: "100%", height: 0.15, anchorY: pos === "0%" ? "top" : "bottom" },
    });
    wrapNode.children = [at("0%", "a"), at("100%", "b")];
  }
  return {
    id: n.id,
    type: "frame",
    name: n.name,
    flex: n.flex,
    box: n.box,
    rotation: n.rotation,
    visibleWhen: n.visibleWhen,
    invert: n.invert,
    layout: { mode: "flow", direction: axis === "horizontal" ? "row" : "column", align: "stretch" },
    clip: true,
    children: [faceA, wrapNode, faceB],
    // marker used by the renderer to emit cable_flag_too_short after layout
    ...({ "x-cableFlag": { faceAId: faceA.id, faceBId: faceB.id, axis } } as object),
  } as FrameNode;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function expandNode(n: LabelNode, opts: ExpandOptions, diags: Diagnostic[], stack: string[] = []): LabelNode {
  switch (n.type) {
    case "component":
      return expandComponent(n, opts, diags, stack);
    case "cableFlag":
      return expandCableFlag(n, opts, diags, stack);
    case "frame":
      return { ...n, children: n.children.map((c) => expandNode(c, opts, diags, stack)) };
    default:
      return n;
  }
}

export function expandDocument(doc: LabelDocument, opts: ExpandOptions): { doc: LabelDocument; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const pages = doc.pages.map((p) => ({ ...p, root: expandNode(p.root, opts, diagnostics) as FrameNode }));
  return { doc: { ...doc, pages }, diagnostics };
}
