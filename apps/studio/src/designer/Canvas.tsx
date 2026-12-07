// Designer work area (spec 10.4 "Mitte"): the real rendering from the preview worker plus an SVG overlay for selection,
// handles, guides, frame outlines and diagnostics. Geometry comes from the engine's LayoutResult.
import { useTranslation } from "react-i18next";
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import type { FrameNode, LabelNode, Sides } from "@tagwerk/label-format";
import type { LayoutEntry } from "@tagwerk/render";
import type { PreviewResult } from "../preview/client.ts";
import { boxGeom, createNode, find, placeFor, setBoxGeom, type Geom } from "./doc.ts";
import { useDesigner, type Tool } from "./store.ts";

export const CSS_PX_PER_MM = 96 / 25.4;

export function sidesOf(s: Sides | undefined): [number, number, number, number] {
  if (s === undefined) return [0, 0, 0, 0];
  if (typeof s === "number") return [s, s, s, s];
  if (s.length === 2) return [s[0], s[1], s[0], s[1]];
  return [s[0], s[1], s[2], s[3]];
}

interface Props {
  preview: PreviewResult | null;
  zoom: number;
  /** grid in mm; 0 = off */
  grid: number;
  snap: boolean;
  interactive: boolean;
}

type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
type Drag =
  | { kind: "move"; ids: string[]; start: { x: number; y: number }; orig: Map<string, Geom> }
  | { kind: "resize"; id: string; handle: Handle; start: { x: number; y: number }; orig: Geom }
  | { kind: "reorder"; id: string; start: { x: number; y: number }; target: { parent: string; index: number; marker: [number, number, number, number] } | null }
  | { kind: "lasso"; start: { x: number; y: number }; cur: { x: number; y: number } }
  | { kind: "divider"; div: Divider; start: { x: number; y: number }; ratio: number };

/** Draggable line between two neighbouring cells of a flow frame that share the space by `grow` (basis 0). */
interface Divider {
  frame: string;
  a: string;
  b: string;
  row: boolean;
  /** position on the main axis and the cross-axis span, page mm */
  at: number;
  from: number;
  to: number;
  /** combined size of both neighbours on the main axis (mm) and their combined grow */
  span: number;
  startA: number;
  grow: number;
}

const sharesByGrow = (n: LabelNode | undefined) => !!n?.flex && (n.flex.grow ?? 0) > 0 && (n.flex.basis === 0 || n.flex.basis === "0%");

const TOOL_NODE: Partial<Record<Tool, () => Parameters<typeof createNode>[1]>> = {
  text: () => "text",
  qr: () => "barcode",
  barcode: () => "barcode",
  image: () => "image",
  rect: () => "shape",
  ellipse: () => "shape",
  line: () => "line",
  frame: () => "frame",
};

export function Canvas({ preview, zoom, grid, snap, interactive }: Props) {
  const { t } = useTranslation();
  const emptyLabel = t("des.emptyCell");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const doc = useDesigner((s) => s.doc);
  const pageIdx = useDesigner((s) => s.pageIdx);
  const selection = useDesigner((s) => s.selection);
  const tool = useDesigner((s) => s.tool);
  const editingText = useDesigner((s) => s.editingText);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [guides, setGuides] = useState<{ x: number[]; y: number[] }>({ x: [], y: [] });

  const page = preview?.pages[pageIdx] ?? preview?.pages[0];
  const pageMm = preview?.pagesMm[pageIdx] ?? preview?.pagesMm[0];
  const pageId = doc.pages[pageIdx]?.id;
  const entries = useMemo(
    // copies of a repeat frame's children ("2~cell", D-171) are drawn but not edited: only the first element is
    () => (preview?.layout ?? []).filter((e) => e.pageId === pageId && e.visible && !e.nodeId.includes("~")),
    [preview, pageId],
  );
  const byId = useMemo(() => new Map(entries.map((e) => [e.nodeId, e])), [entries]);
  const diagNodes = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of preview?.diagnostics ?? []) if (d.nodeId && (d.severity === "error" || !m.has(d.nodeId))) m.set(d.nodeId, d.severity);
    return m;
  }, [preview]);

  const dividers = useMemo(() => {
    const out: Divider[] = [];
    for (const en of entries) {
      const f = find(doc, en.nodeId)?.node;
      if (f?.type !== "frame" || f.layout.mode !== "flow" || f.locked || (f.rotation ?? 0) !== 0) continue;
      const row = f.layout.direction === "row";
      const kids = f.children.filter((c) => byId.has(c.id));
      for (let i = 0; i + 1 < kids.length; i++) {
        const a = kids[i]!, b = kids[i + 1]!;
        if (!sharesByGrow(a) || !sharesByGrow(b)) continue;
        const ea = byId.get(a.id)!, eb = byId.get(b.id)!;
        const endA = row ? ea.xMm + ea.widthMm : ea.yMm + ea.heightMm;
        const startB = row ? eb.xMm : eb.yMm;
        const from = Math.min(row ? ea.yMm : ea.xMm, row ? eb.yMm : eb.xMm);
        const to = Math.max(row ? ea.yMm + ea.heightMm : ea.xMm + ea.widthMm, row ? eb.yMm + eb.heightMm : eb.xMm + eb.widthMm);
        const sizeA = row ? ea.widthMm : ea.heightMm;
        const sizeB = row ? eb.widthMm : eb.heightMm;
        out.push({ frame: f.id, a: a.id, b: b.id, row, at: (endA + startB) / 2, from, to, span: sizeA + sizeB, startA: row ? ea.xMm : ea.yMm, grow: (a.flex!.grow ?? 0) + (b.flex!.grow ?? 0) });
      }
    }
    return out;
  }, [entries, byId, doc]);

  useEffect(() => {
    if (!drag) return;
    const prev = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    window.getSelection()?.removeAllRanges();
    return () => {
      document.body.style.userSelect = prev;
    };
  }, [!!drag]); // eslint-disable-line react-hooks/exhaustive-deps

  // draw the rendering
  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !page) return;
    c.width = page.width;
    c.height = page.height;
    c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(page.rgba), page.width, page.height), 0, 0);
  }, [page]);

  if (!pageMm) return <div className="p-8 text-sm text-zinc-500">…</div>;
  const scale = CSS_PX_PER_MM * zoom; // css px per mm
  const wPx = pageMm.widthMm * scale;
  const hPx = pageMm.heightMm * scale;

  const toMm = (e: { clientX: number; clientY: number }) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  };

  /**
   * Entry under the point: content (text, code, image …) beats frames, so a click on a text inside a cell selects the
   * text and only a click on free space selects the cell (feedback 2026-12-06); among equals the smallest/topmost wins.
   */
  const hit = (p: { x: number; y: number }, filter?: (e: LayoutEntry) => boolean): LayoutEntry | null => {
    let best: LayoutEntry | null = null;
    let bestIsFrame = true;
    for (const e of entries) {
      if (filter && !filter(e)) continue;
      if (p.x >= e.xMm && p.x <= e.xMm + e.widthMm && p.y >= e.yMm && p.y <= e.yMm + e.heightMm) {
        const isFrame = find(doc, e.nodeId)?.node.type === "frame";
        const better = !best || (bestIsFrame && !isFrame) || (bestIsFrame === isFrame && e.widthMm * e.heightMm <= best.widthMm * best.heightMm);
        if (better) {
          best = e;
          bestIsFrame = isFrame;
        }
      }
    }
    return best;
  };

  /** content box of a frame in page mm */
  const contentBox = (f: FrameNode) => {
    const e = byId.get(f.id);
    if (!e) return null;
    const [t, r, b, l] = sidesOf(f.padding);
    const bw = f.border?.widthMm ?? 0;
    return { x: e.xMm + l + bw, y: e.yMm + t + bw, w: e.widthMm - l - r - 2 * bw, h: e.heightMm - t - b - 2 * bw };
  };

  const snapV = (v: number, alt: boolean) => (snap && !alt && grid > 0 ? Math.round(v / grid) * grid : v);

  /** edge/centre snapping against siblings and the parent's content box; returns adjusted geometry + guides */
  const snapToObjects = (g: Geom, parent: FrameNode, self: string[], alt: boolean) => {
    if (!snap || alt) return { g, gx: [] as number[], gy: [] as number[] };
    const cb = contentBox(parent);
    if (!cb) return { g, gx: [], gy: [] };
    const xs = [0, cb.w / 2, cb.w];
    const ys = [0, cb.h / 2, cb.h];
    for (const c of parent.children) {
      if (self.includes(c.id)) continue;
      const e = byId.get(c.id);
      if (!e) continue;
      xs.push(e.xMm - cb.x, e.xMm - cb.x + e.widthMm / 2, e.xMm - cb.x + e.widthMm);
      ys.push(e.yMm - cb.y, e.yMm - cb.y + e.heightMm / 2, e.yMm - cb.y + e.heightMm);
    }
    const tol = 6 / scale; // 6 css px
    const pick = (cands: number[], vals: number[]) => {
      let best: { d: number; at: number; delta: number } | null = null;
      for (const v of vals)
        for (const c of cands) {
          const d = Math.abs(c - v);
          if (d <= tol && (!best || d < best.d)) best = { d, at: c, delta: c - v };
        }
      return best;
    };
    const bx = pick(xs, [g.x, g.x + g.w / 2, g.x + g.w]);
    const by = pick(ys, [g.y, g.y + g.h / 2, g.y + g.h]);
    return {
      g: { ...g, x: g.x + (bx?.delta ?? 0), y: g.y + (by?.delta ?? 0) },
      gx: bx ? [bx.at + cb.x] : [],
      gy: by ? [by.at + cb.y] : [],
    };
  };

  const { apply, begin, end, select } = useDesigner.getState();

  function onPointerDown(e: RPointerEvent<SVGSVGElement>) {
    if (!interactive || e.button !== 0) return;
    e.preventDefault(); // no text selection in the panels while dragging (feedback 2026-12-06)
    (document.activeElement as HTMLElement | null)?.blur?.(); // … but still leave inspector inputs, so tool keys work
    const p = toMm(e);
    const state = useDesigner.getState();
    // insert tool: new node in the frame under the pointer
    const make = TOOL_NODE[tool];
    if (make) {
      const target = hit(p, (x) => find(state.doc, x.nodeId)?.node.type === "frame");
      const frameId = target?.nodeId ?? state.doc.pages[pageIdx]!.root.id;
      let newId = "";
      apply((d) => {
        const f = find(d, frameId)!.node as FrameNode;
        const type = make();
        const n = createNode(d, type, (type === "shape" ? { shape: tool === "ellipse" ? "ellipse" : "rect" } : tool === "barcode" ? { symbology: "code128", value: "12345", flex: {} } : {}) as Partial<LabelNode>);
        const cb = contentBox(f);
        if (f.layout.mode === "absolute" && cb) {
          const w = type === "line" ? 20 : type === "text" ? 20 : 12;
          const h = type === "line" ? 0.5 : type === "text" ? 6 : 12;
          placeFor(n, "absolute", { x: snapV(p.x - cb.x, e.altKey), y: snapV(p.y - cb.y, e.altKey), w, h });
        } else if (type === "frame" || type === "text" || type === "shape") n.flex = { ...(n.flex ?? {}), grow: 1 };
        f.children.push(n);
        newId = n.id;
      });
      select([newId]);
      useDesigner.getState().setTool("select");
      return;
    }
    const h = hit(p);
    if (!h) {
      select([]);
      setDrag({ kind: "lasso", start: p, cur: p });
      svgRef.current!.setPointerCapture(e.pointerId);
      return;
    }
    // clicking inside the current selection keeps it (drag of a multi-selection)
    let ids = state.selection.includes(h.nodeId) ? state.selection : [h.nodeId];
    if (e.shiftKey) ids = state.selection.includes(h.nodeId) ? state.selection.filter((x) => x !== h.nodeId) : [...state.selection, h.nodeId];
    select(ids);
    if (e.shiftKey) return;
    const loc = find(state.doc, h.nodeId);
    if (!loc?.parent || loc.node.locked) return;
    svgRef.current!.setPointerCapture(e.pointerId);
    if (loc.parent.layout.mode === "absolute") {
      const orig = new Map<string, Geom>();
      for (const id of ids) {
        const l = find(state.doc, id);
        const cb = l?.parent ? contentBox(l.parent) : null;
        if (!l?.node.box || !cb || l.parent!.layout.mode !== "absolute" || l.node.locked) continue;
        orig.set(id, boxGeom(l.node.box, cb.w, cb.h));
      }
      begin();
      setDrag({ kind: "move", ids: [...orig.keys()], start: p, orig });
    } else {
      setDrag({ kind: "reorder", id: h.nodeId, start: p, target: null });
    }
  }

  function startDivider(e: RPointerEvent, dv: Divider) {
    e.stopPropagation();
    e.preventDefault();
    if (e.button !== 0) return;
    svgRef.current!.setPointerCapture(e.pointerId);
    begin();
    setDrag({ kind: "divider", div: dv, start: toMm(e), ratio: (dv.at - dv.startA) / dv.span });
  }

  function startResize(e: RPointerEvent, id: string, handle: Handle) {
    e.stopPropagation();
    e.preventDefault();
    const l = find(useDesigner.getState().doc, id);
    const cb = l?.parent ? contentBox(l.parent) : null;
    if (!l?.node.box || !cb) return;
    svgRef.current!.setPointerCapture(e.pointerId);
    begin();
    setDrag({ kind: "resize", id, handle, start: toMm(e), orig: boxGeom(l.node.box, cb.w, cb.h) });
  }

  function onPointerMove(e: RPointerEvent<SVGSVGElement>) {
    if (!drag) return;
    const p = toMm(e);
    const dx = p.x - drag.start.x;
    const dy = p.y - drag.start.y;
    const d0 = useDesigner.getState().doc;
    if (drag.kind === "lasso") {
      setDrag({ ...drag, cur: p });
      return;
    }
    if (drag.kind === "divider") {
      const dv = drag.div;
      const pos = dv.row ? p.x : p.y;
      // cells keep at least 5 % of the pair; snapping to 5 % steps unless Alt is held
      let r = Math.min(0.95, Math.max(0.05, (pos - dv.startA) / dv.span));
      if (snap && !e.altKey) r = Math.round(r * 20) / 20;
      if (r === drag.ratio) return;
      setDrag({ ...drag, ratio: r });
      apply((d) => {
        const a = find(d, dv.a)?.node, b = find(d, dv.b)?.node;
        if (!a?.flex || !b?.flex) return;
        a.flex.grow = Math.round(dv.grow * r * 1000) / 1000;
        b.flex.grow = Math.round(dv.grow * (1 - r) * 1000) / 1000;
      });
      return;
    }
    if (drag.kind === "move") {
      const first = drag.ids[0];
      if (!first) return;
      const parent = find(d0, first)!.parent!;
      const o = drag.orig.get(first)!;
      let g = { ...o, x: snapV(o.x + dx, e.altKey), y: snapV(o.y + dy, e.altKey) };
      const s = snapToObjects(g, parent, drag.ids, e.altKey);
      g = s.g;
      setGuides({ x: s.gx, y: s.gy });
      const ddx = g.x - o.x;
      const ddy = g.y - o.y;
      apply((d) => {
        for (const id of drag.ids) {
          const l = find(d, id)!;
          const cb = contentBox(l.parent!)!;
          const og = drag.orig.get(id)!;
          l.node.box = setBoxGeom(l.node.box!, { ...og, x: og.x + ddx, y: og.y + ddy }, cb.w, cb.h);
        }
      });
      return;
    }
    if (drag.kind === "resize") {
      const o = drag.orig;
      let { x, y, w, h } = o;
      const hd = drag.handle;
      const centre = e.altKey;
      if (hd.includes("e")) w = o.w + dx * (centre ? 2 : 1);
      if (hd.includes("s")) h = o.h + dy * (centre ? 2 : 1);
      if (hd.includes("w")) {
        w = o.w - dx * (centre ? 2 : 1);
        x = centre ? o.x + dx : o.x + dx;
      }
      if (hd.includes("n")) {
        h = o.h - dy * (centre ? 2 : 1);
        y = o.y + dy;
      }
      if (e.shiftKey && o.w > 0 && o.h > 0) {
        const r = o.w / o.h;
        if (hd === "n" || hd === "s") w = h * r;
        else h = w / r;
        if (hd.includes("n")) y = o.y + o.h - h;
        if (hd.includes("w")) x = o.x + o.w - w;
      }
      if (centre) {
        x = o.x + (o.w - w) / 2;
        y = o.y + (o.h - h) / 2;
      }
      const snapped = { x: snapV(x, e.altKey), y: snapV(y, e.altKey), w: Math.max(0.2, snapV(w, e.altKey)), h: Math.max(0.2, snapV(h, e.altKey)) };
      apply((d) => {
        const l = find(d, drag.id)!;
        const cb = contentBox(l.parent!)!;
        l.node.box = setBoxGeom(l.node.box!, snapped, cb.w, cb.h);
      });
      return;
    }
    if (drag.kind === "reorder" && Math.hypot(dx, dy) > 1) {
      // insertion point among the flow parent's children (or another flow frame under the pointer)
      const frameEntry = hit(p, (x) => {
        const n = find(d0, x.nodeId)?.node;
        return n?.type === "frame" && n.layout.mode === "flow" && x.nodeId !== drag.id && !isInside(d0, x.nodeId, drag.id);
      });
      if (!frameEntry) return setDrag({ ...drag, target: null });
      const f = find(d0, frameEntry.nodeId)!.node as FrameNode;
      const lay = f.layout as Extract<FrameNode["layout"], { mode: "flow" }>;
      const row = lay.direction === "row";
      const kids = f.children.filter((c) => c.id !== drag.id).map((c) => byId.get(c.id)).filter(Boolean) as LayoutEntry[];
      let index = kids.length;
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i]!;
        if ((row ? p.x : p.y) < (row ? k.xMm + k.widthMm / 2 : k.yMm + k.heightMm / 2)) {
          index = i;
          break;
        }
      }
      const ref = kids[index] ?? kids[index - 1];
      const cb = contentBox(f)!;
      const at = ref ? (kids[index] ? (row ? ref.xMm : ref.yMm) : row ? ref.xMm + ref.widthMm : ref.yMm + ref.heightMm) : row ? cb.x : cb.y;
      const marker: [number, number, number, number] = row ? [at, cb.y, at, cb.y + cb.h] : [cb.x, at, cb.x + cb.w, at];
      // index among all children (including the dragged one)
      const realIndex = index < kids.length ? f.children.findIndex((c) => c.id === kids[index]!.nodeId) : f.children.length;
      setDrag({ ...drag, target: { parent: f.id, index: realIndex, marker } });
    }
  }

  function onPointerUp() {
    if (!drag) return;
    if (drag.kind === "move" || drag.kind === "resize" || drag.kind === "divider") end();
    if (drag.kind === "lasso") {
      const x0 = Math.min(drag.start.x, drag.cur.x);
      const x1 = Math.max(drag.start.x, drag.cur.x);
      const y0 = Math.min(drag.start.y, drag.cur.y);
      const y1 = Math.max(drag.start.y, drag.cur.y);
      if (x1 - x0 > 0.5 || y1 - y0 > 0.5) {
        const root = doc.pages[pageIdx]!.root.id;
        select(
          entries
            .filter((en) => en.nodeId !== root && en.xMm >= x0 && en.yMm >= y0 && en.xMm + en.widthMm <= x1 && en.yMm + en.heightMm <= y1)
            .filter((en) => {
              // only top-most fully enclosed nodes
              const parent = find(doc, en.nodeId)?.parent;
              return !parent || !entries.some((o) => o.nodeId === parent.id && o.nodeId !== root && o.xMm >= x0 && o.yMm >= y0 && o.xMm + o.widthMm <= x1 && o.yMm + o.heightMm <= y1);
            })
            .map((en) => en.nodeId),
        );
      }
    }
    if (drag.kind === "reorder" && drag.target) {
      const t = drag.target;
      const geomEntry = byId.get(drag.id);
      apply((d) => {
        const src = find(d, drag.id)!;
        const parentBefore = src.parent!;
        const sameParent = parentBefore.id === t.parent;
        parentBefore.children.splice(src.index, 1);
        const dst = find(d, t.parent)!.node as FrameNode;
        let idx = t.index;
        if (sameParent && src.index < idx) idx--;
        if (!sameParent) {
          const lay = dst.layout as Extract<FrameNode["layout"], { mode: "flow" }>;
          placeFor(src.node, "flow", geomEntry ? { x: 0, y: 0, w: geomEntry.widthMm, h: geomEntry.heightMm } : null, lay.direction);
        }
        dst.children.splice(Math.max(0, idx), 0, src.node);
      });
    }
    setDrag(null);
    setGuides({ x: [], y: [] });
  }

  function onDoubleClick(e: React.MouseEvent<SVGSVGElement>) {
    if (!interactive) return;
    const h = hit(toMm(e));
    if (!h) return;
    const n = find(doc, h.nodeId)?.node;
    if (n?.type === "text" && typeof n.content === "string" && !n.locked) useDesigner.getState().setEditingText(n.id);
  }

  const handles: [Handle, number, number][] = [
    ["nw", 0, 0], ["n", 0.5, 0], ["ne", 1, 0], ["e", 1, 0.5], ["se", 1, 1], ["s", 0.5, 1], ["sw", 0, 1], ["w", 0, 0.5],
  ];
  const hs = 7 / scale; // handle size 7 css px
  const sw = 1 / scale;
  const editEntry = editingText ? byId.get(editingText) : null;
  const editNode = editingText ? find(doc, editingText)?.node : null;

  return (
    <div className="relative" style={{ width: wPx, height: hPx }}>
      <canvas
        ref={canvasRef}
        className="absolute inset-0 bg-white shadow-sm ring-1 ring-zinc-300 dark:ring-zinc-700"
        style={{ width: wPx, height: hPx, imageRendering: zoom >= 3 ? "pixelated" : "auto" }}
      />
      <svg
        ref={svgRef}
        className="absolute inset-0 touch-none select-none"
        width={wPx}
        height={hPx}
        viewBox={`0 0 ${pageMm.widthMm} ${pageMm.heightMm}`}
        style={{ cursor: tool !== "select" ? "crosshair" : "default" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={onDoubleClick}
        data-testid="designer-canvas"
        data-layout-count={entries.length}
      >
        {/* frame outlines */}
        {entries.map((en) => {
          const n = find(doc, en.nodeId)?.node;
          if (n?.type !== "frame") return null;
          const empty = n.children.length === 0;
          const fs = Math.max(0.8, Math.min(2.6, en.heightMm * 0.28, en.widthMm * 0.16));
          return (
            <g key={`f-${en.nodeId}`} pointerEvents="none" data-empty-cell={empty || undefined}>
              <rect x={en.xMm} y={en.yMm} width={en.widthMm} height={en.heightMm} fill={empty ? "rgba(37,99,235,0.06)" : "none"} stroke={empty ? "#60a5fa" : "#94a3b8"} strokeWidth={sw} strokeDasharray={`${3 / scale} ${2 / scale}`} />
              {empty && en.widthMm > 4 && en.heightMm > 2 && (
                <text x={en.xMm + en.widthMm / 2} y={en.yMm + en.heightMm / 2} fontSize={fs} textAnchor="middle" dominantBaseline="central" fill="#3b82f6" style={{ fontFamily: "system-ui, sans-serif" }}>
                  {emptyLabel}
                </text>
              )}
            </g>
          );
        })}
        {/* diagnostics markers */}
        {[...diagNodes].map(([id, sev]) => {
          const en = byId.get(id);
          if (!en) return null;
          return <rect key={`d-${id}`} x={en.xMm} y={en.yMm} width={en.widthMm} height={en.heightMm} fill={sev === "error" ? "rgba(220,38,38,0.12)" : "rgba(217,119,6,0.10)"} stroke={sev === "error" ? "#dc2626" : "#d97706"} strokeWidth={sw} pointerEvents="none" />;
        })}
        {/* selection */}
        {selection.map((id) => {
          const en = byId.get(id);
          if (!en) return null;
          const loc = find(doc, id);
          const abs = loc?.parent?.layout.mode === "absolute" && !loc.node.locked && selection.length === 1;
          return (
            <g key={`s-${id}`}>
              <rect x={en.xMm} y={en.yMm} width={en.widthMm} height={en.heightMm} fill="none" stroke="#2563eb" strokeWidth={1.5 * sw} pointerEvents="none" />
              {abs &&
                handles.map(([h, fx, fy]) => (
                  <rect
                    key={h}
                    x={en.xMm + fx * en.widthMm - hs / 2}
                    y={en.yMm + fy * en.heightMm - hs / 2}
                    width={hs}
                    height={hs}
                    fill="white"
                    stroke="#2563eb"
                    strokeWidth={sw}
                    style={{ cursor: `${h}-resize` }}
                    onPointerDown={(e) => startResize(e, id, h)}
                  />
                ))}
            </g>
          );
        })}
        {/* draggable lines between cells */}
        {interactive && tool === "select" && dividers.map((dv) => {
          const active = drag?.kind === "divider" && drag.div.a === dv.a && drag.div.b === dv.b;
          const thick = 8 / scale;
          const [x1, y1, x2, y2] = dv.row ? [dv.at, dv.from, dv.at, dv.to] : [dv.from, dv.at, dv.to, dv.at];
          return (
            <g key={`dv-${dv.a}-${dv.b}`} className="group" data-testid="cell-divider" data-divider={`${dv.a}|${dv.b}`}>
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="transparent" strokeWidth={thick} style={{ cursor: dv.row ? "col-resize" : "row-resize" }} onPointerDown={(e) => startDivider(e, dv)} />
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#2563eb" strokeWidth={2 * sw} pointerEvents="none" className={active ? "" : "opacity-0 group-hover:opacity-100"} />
              {active && (
                <text x={dv.row ? dv.at : (dv.from + dv.to) / 2} y={dv.row ? (dv.from + dv.to) / 2 : dv.at} fontSize={Math.max(1.2, 11 / scale)} textAnchor="middle" dominantBaseline="central" fill="#1d4ed8" stroke="white" strokeWidth={3 / scale} paintOrder="stroke" pointerEvents="none" style={{ fontFamily: "system-ui, sans-serif" }}>
                  {Math.round(drag.ratio * 100)} % | {Math.round((1 - drag.ratio) * 100)} %
                </text>
              )}
            </g>
          );
        })}
        {guides.x.map((x, i) => <line key={`gx${i}`} x1={x} x2={x} y1={0} y2={pageMm.heightMm} stroke="#ec4899" strokeWidth={sw} pointerEvents="none" />)}
        {guides.y.map((y, i) => <line key={`gy${i}`} y1={y} y2={y} x1={0} x2={pageMm.widthMm} stroke="#ec4899" strokeWidth={sw} pointerEvents="none" />)}
        {drag?.kind === "reorder" && drag.target && (
          <line x1={drag.target.marker[0]} y1={drag.target.marker[1]} x2={drag.target.marker[2]} y2={drag.target.marker[3]} stroke="#2563eb" strokeWidth={3 * sw} pointerEvents="none" />
        )}
        {drag?.kind === "lasso" && (
          <rect
            x={Math.min(drag.start.x, drag.cur.x)}
            y={Math.min(drag.start.y, drag.cur.y)}
            width={Math.abs(drag.cur.x - drag.start.x)}
            height={Math.abs(drag.cur.y - drag.start.y)}
            fill="rgba(37,99,235,0.08)"
            stroke="#2563eb"
            strokeWidth={sw}
            pointerEvents="none"
          />
        )}
      </svg>
      {editEntry && editNode?.type === "text" && typeof editNode.content === "string" && (
        <InlineText
          key={editNode.id}
          initial={editNode.content}
          style={{ left: editEntry.xMm * scale, top: editEntry.yMm * scale, width: Math.max(editEntry.widthMm * scale, 80), height: Math.max(editEntry.heightMm * scale, 28) }}
          onChange={(v, first) => {
            if (first) begin();
            apply((d) => {
              const n = find(d, editNode.id)?.node;
              if (n?.type === "text") n.content = v;
            });
          }}
          onDone={() => {
            end();
            useDesigner.getState().setEditingText(null);
          }}
        />
      )}
    </div>
  );
}

function isInside(doc: Parameters<typeof find>[0], id: string, ancestor: string): boolean {
  let cur = find(doc, id);
  while (cur?.parent) {
    if (cur.parent.id === ancestor) return true;
    cur = find(doc, cur.parent.id);
  }
  return false;
}

/** Overlay editor for inline text (spec 10.4 "Text"): live preview while typing; Esc/Ctrl+Enter/blur closes. */
function InlineText({
  initial,
  style,
  onChange,
  onDone,
}: {
  initial: string;
  style: React.CSSProperties;
  onChange(v: string, first: boolean): void;
  onDone(): void;
}) {
  const [v, setV] = useState(initial);
  const first = useRef(true);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <textarea
      ref={ref}
      value={v}
      aria-label="Text"
      className="absolute z-10 resize-none rounded border-2 border-blue-500 bg-white/90 p-1 font-mono text-xs text-zinc-900 outline-none"
      style={style}
      onChange={(e) => {
        setV(e.target.value);
        onChange(e.target.value, first.current);
        first.current = false;
      }}
      onBlur={onDone}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) onDone();
      }}
    />
  );
}
