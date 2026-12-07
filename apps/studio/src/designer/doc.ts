// Tree helpers for the designer (spec 10.4). Documents are edited as plain objects; every helper works on a mutable
// copy that the store produced (see store.ts), so helpers mutate in place.
import type {
  AbsBox,
  FieldDef,
  FrameNode,
  LabelDocument,
  LabelNode,
  Length,
  NodeType,
} from "@tagwerk/label-format";

export interface Located {
  node: LabelNode;
  parent: FrameNode | null;
  index: number;
  pageIdx: number;
}

/** Children of a node as the designer sees them (frames; the face of a cable flag). */
export function childrenOf(n: LabelNode): LabelNode[] | null {
  if (n.type === "frame") return n.children;
  if (n.type === "cableFlag") return [n.face];
  return null;
}

export function walk(n: LabelNode, fn: (n: LabelNode, parent: FrameNode | null, depth: number) => void, parent: FrameNode | null = null, depth = 0) {
  fn(n, parent, depth);
  const kids = childrenOf(n);
  if (kids) for (const c of kids) walk(c, fn, n.type === "frame" ? n : (n as unknown as FrameNode), depth + 1);
}

export function find(doc: LabelDocument, id: string): Located | null {
  for (let p = 0; p < doc.pages.length; p++) {
    const root = doc.pages[p]!.root;
    if (root.id === id) return { node: root, parent: null, index: 0, pageIdx: p };
    let hit: Located | null = null;
    walk(root, (n, parent) => {
      if (hit || n.id !== id || !parent) return;
      const kids = childrenOf(parent as LabelNode) ?? [];
      hit = { node: n, parent: parent.type === "frame" ? parent : null, index: kids.indexOf(n), pageIdx: p };
    });
    if (hit) return hit;
  }
  return null;
}

/** D-171: the list field whose elements `id` is repeated for (an ancestor frame with `repeat`), else null. */
export function repeatScope(doc: LabelDocument, id: string): FieldDef | null {
  for (const p of doc.pages) {
    let found: FieldDef | null | undefined;
    const visit = (n: LabelNode, scope: FieldDef | null) => {
      if (found !== undefined) return;
      if (n.id === id) {
        found = scope;
        return;
      }
      if (n.type !== "frame") return;
      const inner = n.repeat ? (doc.fields.find((f) => f.key === n.repeat!.field && f.type === "list") ?? scope) : scope;
      n.children.forEach((c) => visit(c, inner));
    };
    visit(p.root, null);
    if (found !== undefined) return found;
  }
  return null;
}

export function allIds(doc: LabelDocument): Set<string> {
  const ids = new Set<string>();
  for (const p of doc.pages) walk(p.root, (n) => ids.add(n.id));
  return ids;
}

const PREFIX: Record<NodeType, string> = {
  frame: "frame",
  text: "text",
  barcode: "code",
  image: "img",
  shape: "shape",
  line: "line",
  path: "path",
  table: "table",
  component: "comp",
  cableFlag: "flag",
};

export function freshId(doc: LabelDocument, type: NodeType, taken: Set<string> = allIds(doc)): string {
  for (let i = 1; ; i++) {
    const id = `${PREFIX[type]}${i}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/** Deep copy with new ids (paste, duplicate, component insert). */
export function reId<N extends LabelNode>(doc: LabelDocument, n: N, taken = allIds(doc)): N {
  const c = structuredClone(n);
  walk(c, (x) => {
    x.id = freshId(doc, x.type, taken);
  });
  return c;
}

export function removeNode(doc: LabelDocument, id: string): LabelNode | null {
  const at = find(doc, id);
  if (!at?.parent) return null;
  at.parent.children.splice(at.index, 1);
  return at.node;
}

export function isAbsolute(f: FrameNode | null): boolean {
  return f?.layout.mode === "absolute";
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Geometry in the parent's content box, mm. */
export interface Geom {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Placement change when a node moves between flow and absolute parents (spec 10.4: "Geometrie bleibt optisch"). */
export function placeFor(n: LabelNode, parentMode: "flow" | "absolute", g: Geom | null, parentDir: "row" | "column" = "column") {
  if (parentMode === "absolute") {
    delete n.flex;
    n.box = g
      ? { x: r2(g.x), y: r2(g.y), width: r2(g.w), height: r2(g.h) }
      : (n.box ?? { x: 2, y: 2, width: 20, height: 8 });
  } else {
    delete n.box;
    if (g) n.flex = { ...(n.flex ?? {}), basis: r2(parentDir === "row" ? g.w : g.h), grow: 0, shrink: 1 };
  }
}

export function lengthMm(l: Length | undefined, ref: number): number {
  if (l === undefined) return 0;
  if (typeof l === "number") return l;
  return (parseFloat(l) / 100) * ref;
}

/** Absolute box → top-left geometry in mm (anchors resolved). */
export function boxGeom(b: AbsBox, pw: number, ph: number): Geom {
  const w = lengthMm(b.width, pw);
  const h = lengthMm(b.height, ph);
  let x = lengthMm(b.x, pw);
  let y = lengthMm(b.y, ph);
  if (b.anchorX === "center") x -= w / 2;
  else if (b.anchorX === "right") x -= w;
  if (b.anchorY === "middle") y -= h / 2;
  else if (b.anchorY === "bottom") y -= h;
  return { x, y, w, h };
}

/** Writes a top-left geometry back into a box, keeping its anchors and units (mm or %). */
export function setBoxGeom(b: AbsBox, g: Geom, pw: number, ph: number): AbsBox {
  let x = g.x;
  let y = g.y;
  if (b.anchorX === "center") x += g.w / 2;
  else if (b.anchorX === "right") x += g.w;
  if (b.anchorY === "middle") y += g.h / 2;
  else if (b.anchorY === "bottom") y += g.h;
  const unit = (old: Length, v: number, ref: number): Length =>
    typeof old === "string" ? (`${r2((v / ref) * 100)}%` as Length) : r2(v);
  return { ...b, x: unit(b.x, x, pw), y: unit(b.y, y, ph), width: unit(b.width, g.w, pw), height: unit(b.height, g.h, ph) };
}

/** Default node for the insert menu / tool keys. */
export function createNode(doc: LabelDocument, type: NodeType, extra: Partial<LabelNode> = {}): LabelNode {
  const id = freshId(doc, type);
  const base = { id };
  let n: LabelNode;
  switch (type) {
    case "text":
      n = { ...base, type, content: "Text", style: { sizeMm: 3 }, fit: { mode: "shrink", minSizeMm: 1.5 } };
      break;
    case "barcode":
      n = { ...base, type, symbology: "qr", value: "https://example.org", flex: { aspectRatio: 1 } };
      break;
    case "image":
      n = { ...base, type, source: { binding: "" }, fit: "contain", dither: "atkinson" };
      break;
    case "shape":
      n = { ...base, type, shape: "rect", stroke: { widthMm: 0.4 }, fill: "none" };
      break;
    case "line":
      n = { ...base, type, direction: "horizontal", widthMm: 0.3 };
      break;
    case "frame":
      n = { ...base, type, layout: { mode: "flow", direction: "column", gap: 1 }, padding: 0.5, children: [] };
      break;
    case "table":
      n = {
        ...base,
        type,
        columns: [{ weight: 1, header: "A" }, { weight: 1, header: "B" }],
        rows: [["1", "2"]],
        borders: "all",
        style: { sizeMm: 2.2 },
      };
      break;
    case "path":
      n = { ...base, type, d: "M0 0 L10 10", viewBox: [0, 0, 10, 10], stroke: { widthMm: 0.3 } };
      break;
    default:
      throw new Error(`createNode: ${type}`);
  }
  return { ...n, ...extra } as LabelNode;
}

/** Fields referenced by `{{…}}` in a string (top-level identifiers only). */
export function referencedFields(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/\{\{\s*([A-Za-z_][\w]*)/g)) out.push(m[1]!);
  return out;
}

export function emptyDocument(): LabelDocument {
  return {
    format: "tagwerk.label/1",
    size: { mode: "flexible", designWidthMm: 50, designHeightMm: 25 },
    fields: [{ key: "text", label: "Text", type: "text", required: true, sample: "Beispiel" }],
    pages: [
      {
        id: "p1",
        root: {
          id: "root",
          type: "frame",
          padding: 1.5,
          layout: { mode: "flow", direction: "column", gap: 1, justify: "center" },
          children: [
            { id: "text1", type: "text", content: "{{text}}", style: { sizeMm: 5 }, fit: { mode: "both", minSizeMm: 2, maxSizeMm: 12 }, alignH: "center", flex: { grow: 1 } },
          ],
        },
      },
    ],
  };
}

// ------------------------------------------------------------------------------------------------ splitting (grid)

/** An empty flow cell: shares the space evenly with its siblings and centers what is put into it. */
export function emptyCell(doc: LabelDocument, taken: Set<string> = allIds(doc)): FrameNode {
  return {
    id: freshId(doc, "frame", taken),
    type: "frame",
    name: "Zelle",
    layout: { mode: "flow", direction: "column", gap: 0.5, justify: "center", align: "stretch" },
    flex: { grow: 1, shrink: 1, basis: 0 },
    children: [],
  };
}

export const isEmptyFrame = (n: LabelNode | undefined): n is FrameNode => n?.type === "frame" && n.children.length === 0;

/**
 * Splits a node into `count` cells side by side (`row`) or stacked (`column`), user feedback 2026-12-06:
 * - an empty frame (or the root) gets `count` empty cells; a root with content keeps it in the first cell;
 * - any other node is wrapped in a new flow frame together with `count − 1` empty cells.
 * Returns the id of the frame that now holds the cells.
 */
export function splitNode(doc: LabelDocument, id: string, dir: "row" | "column", count: number, dividers = false): string | null {
  const at = find(doc, id);
  if (!at) return null;
  const taken = allIds(doc);
  const cells = (n: number) => Array.from({ length: n }, () => emptyCell(doc, taken));
  const layout = { mode: "flow" as const, direction: dir, gap: 1, align: "stretch" as const, ...(dividers ? { dividers: { widthMm: 0.3 } } : {}) };
  const node = at.node;
  if (node.type === "frame" && (node.children.length === 0 || !at.parent)) {
    if (node.children.length) {
      // root with content: the content moves into the first cell (keeping the root's layout there)
      const first = emptyCell(doc, taken);
      first.layout = node.layout;
      first.children = node.children;
      for (const c of first.children) if (node.layout.mode === "flow" && !c.flex) c.flex = { grow: 1 };
      node.children = [first, ...cells(count - 1)];
    } else node.children = cells(count);
    node.layout = layout;
    return node.id;
  }
  if (!at.parent) return null;
  const wrapper: FrameNode = {
    id: freshId(doc, "frame", taken),
    type: "frame",
    layout,
    children: [],
    ...(node.flex ? { flex: node.flex } : { flex: { grow: 1, shrink: 1, basis: 0 } }),
    ...(node.box ? { box: node.box } : {}),
  };
  delete node.box;
  // the existing element gets a cell of its own, so hiding it (hideWhenEmpty, visibleWhen) keeps the grid intact
  const own = emptyCell(doc, taken);
  own.name = undefined;
  node.flex = { grow: 1, ...(node.flex?.aspectRatio ? { aspectRatio: node.flex.aspectRatio } : {}) };
  own.children = [node];
  wrapper.children = [own, ...cells(count - 1)];
  at.parent.children.splice(at.index, 1, wrapper);
  return wrapper.id;
}

/** 2×2 (or rows×cols) grid in the given node. */
export function gridNode(doc: LabelDocument, id: string, rows: number, cols: number): string | null {
  const outer = splitNode(doc, id, "column", rows);
  if (!outer) return null;
  const f = find(doc, outer)!.node as FrameNode;
  for (const c of [...f.children]) splitNode(doc, c.id, "row", cols);
  return outer;
}
