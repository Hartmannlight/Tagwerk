// Tree helpers for the designer (spec 10.4). Documents are edited as plain objects; every helper works on a mutable
// copy that the store produced (see store.ts), so helpers mutate in place.
import type {
  AbsBox,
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
