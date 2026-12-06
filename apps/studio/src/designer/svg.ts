// SVG import (spec 10.4 "Weitere Elemente"): path, rect, circle, ellipse, line, polyline, polygon and g with transforms
// become one `path` node (black/white/no fill only). Anything else → null, the caller embeds the SVG as raster image.
import type { PathNode } from "@tagwerk/label-format";

type M = [number, number, number, number, number, number];
const I: M = [1, 0, 0, 1, 0, 0];
const mul = (a: M, b: M): M => [
  a[0] * b[0] + a[2] * b[1],
  a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4],
  a[1] * b[4] + a[3] * b[5] + a[5],
];

function parseTransform(s: string | null): M {
  let m = I;
  if (!s) return m;
  for (const [, fn, args] of s.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const a = args!.split(/[\s,]+/).filter(Boolean).map(Number);
    let t: M = I;
    if (fn === "matrix" && a.length === 6) t = a as M;
    else if (fn === "translate") t = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0];
    else if (fn === "scale") t = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0];
    else if (fn === "rotate") {
      const r = ((a[0] ?? 0) * Math.PI) / 180;
      const c = Math.cos(r);
      const s2 = Math.sin(r);
      t = [c, s2, -s2, c, 0, 0];
      if (a.length === 3) t = mul(mul([1, 0, 0, 1, a[1]!, a[2]!], t), [1, 0, 0, 1, -a[1]!, -a[2]!]);
    } else if (fn === "skewX") t = [1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
    else if (fn === "skewY") t = [1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
    m = mul(m, t);
  }
  return m;
}

const num = (el: Element, k: string) => parseFloat(el.getAttribute(k) ?? "0") || 0;
const f = (v: number) => String(Math.round(v * 1000) / 1000);

/** Absolute path commands with points transformed (arcs are approximated by their end points' line when transformed with skew). */
function transformPath(d: string, m: M): string {
  if (m === I) return d;
  const tp = (x: number, y: number) => `${f(m[0] * x + m[2] * y + m[4])} ${f(m[1] * x + m[3] * y + m[5])}`;
  const out: string[] = [];
  const toks = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
  let i = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  const n = () => parseFloat(toks[i++]!);
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i]!)) cmd = toks[i++]!;
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const px = (v: number) => (rel ? cx + v : v);
    const py = (v: number) => (rel ? cy + v : v);
    if (C === "Z") {
      out.push("Z");
      cx = sx;
      cy = sy;
      continue;
    }
    if (C === "M" || C === "L" || C === "T") {
      const x = px(n());
      const y = py(n());
      out.push(`${C === "M" ? "M" : C === "T" ? "T" : "L"}${tp(x, y)}`);
      if (C === "M") {
        sx = x;
        sy = y;
        cmd = rel ? "l" : "L";
      }
      cx = x;
      cy = y;
    } else if (C === "H" || C === "V") {
      const v = n();
      const x = C === "H" ? (rel ? cx + v : v) : cx;
      const y = C === "V" ? (rel ? cy + v : v) : cy;
      out.push(`L${tp(x, y)}`);
      cx = x;
      cy = y;
    } else if (C === "C") {
      const p = [px(n()), py(n()), px(n()), py(n()), px(n()), py(n())];
      out.push(`C${tp(p[0]!, p[1]!)} ${tp(p[2]!, p[3]!)} ${tp(p[4]!, p[5]!)}`);
      cx = p[4]!;
      cy = p[5]!;
    } else if (C === "S" || C === "Q") {
      const p = [px(n()), py(n()), px(n()), py(n())];
      out.push(`${C}${tp(p[0]!, p[1]!)} ${tp(p[2]!, p[3]!)}`);
      cx = p[2]!;
      cy = p[3]!;
    } else if (C === "A") {
      const rx = n();
      const ry = n();
      const rot = n();
      const large = n();
      const sweep = n();
      const x = px(n());
      const y = py(n());
      const sc = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
      const flip = m[0] * m[3] - m[1] * m[2] < 0 ? 1 - sweep : sweep;
      out.push(`A${f(rx * sc)} ${f(ry * sc)} ${f(rot)} ${large} ${flip} ${tp(x, y)}`);
      cx = x;
      cy = y;
    } else i++; // unknown → skip
  }
  return out.join(" ");
}

function shapeToPath(el: Element): string | null {
  switch (el.tagName.toLowerCase()) {
    case "path":
      return el.getAttribute("d");
    case "rect": {
      const x = num(el, "x");
      const y = num(el, "y");
      const w = num(el, "width");
      const h = num(el, "height");
      return `M${f(x)} ${f(y)} H${f(x + w)} V${f(y + h)} H${f(x)} Z`;
    }
    case "circle":
    case "ellipse": {
      const cx = num(el, "cx");
      const cy = num(el, "cy");
      const rx = el.tagName === "circle" ? num(el, "r") : num(el, "rx");
      const ry = el.tagName === "circle" ? num(el, "r") : num(el, "ry");
      return `M${f(cx - rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)} Z`;
    }
    case "line":
      return `M${f(num(el, "x1"))} ${f(num(el, "y1"))} L${f(num(el, "x2"))} ${f(num(el, "y2"))}`;
    case "polyline":
    case "polygon": {
      const pts = (el.getAttribute("points") ?? "").trim().split(/[\s,]+/).map(Number);
      if (pts.length < 4) return null;
      let d = `M${f(pts[0]!)} ${f(pts[1]!)}`;
      for (let i = 2; i + 1 < pts.length; i += 2) d += ` L${f(pts[i]!)} ${f(pts[i + 1]!)}`;
      return el.tagName === "polygon" ? `${d} Z` : d;
    }
    default:
      return null;
  }
}

const isBw = (c: string | null) => !c || /^(none|black|white|#000(000)?|#fff(fff)?|currentcolor)$/i.test(c.trim());

export interface SvgImport {
  node: Omit<PathNode, "id"> | null;
  unsupported: string[];
}

export function importSvg(text: string): SvgImport {
  const dom = new DOMParser().parseFromString(text, "image/svg+xml");
  const svg = dom.documentElement;
  if (svg.tagName.toLowerCase() !== "svg") return { node: null, unsupported: ["kein SVG"] };
  const unsupported = new Set<string>();
  const parts: string[] = [];
  let anyFill = false;
  let anyStroke = false;
  const visit = (el: Element, m: M) => {
    const tag = el.tagName.toLowerCase();
    const mm = mul(m, parseTransform(el.getAttribute("transform")));
    const fill = el.getAttribute("fill") ?? (el as HTMLElement).style?.fill ?? null;
    const stroke = el.getAttribute("stroke") ?? null;
    if (!isBw(fill)) unsupported.add(`fill=${fill}`);
    if (!isBw(stroke)) unsupported.add(`stroke=${stroke}`);
    if (tag === "svg" || tag === "g") {
      for (const c of Array.from(el.children)) visit(c, mm);
      return;
    }
    if (["title", "desc", "metadata", "defs"].includes(tag)) return;
    const d = shapeToPath(el);
    if (!d) {
      unsupported.add(tag);
      return;
    }
    if (fill !== "none") anyFill = true;
    if (stroke && stroke !== "none") anyStroke = true;
    parts.push(transformPath(d, mm));
  };
  for (const c of Array.from(svg.children)) visit(c, I);
  const vb = (svg.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const viewBox: [number, number, number, number] =
    vb.length === 4 && vb.every(Number.isFinite) ? (vb as [number, number, number, number]) : [0, 0, num(svg, "width") || 100, num(svg, "height") || 100];
  if (!parts.length || unsupported.size) return { node: null, unsupported: [...unsupported] };
  return {
    node: {
      type: "path",
      d: parts.join(" "),
      viewBox,
      preserveAspect: true,
      fill: anyFill || !anyStroke ? "black" : "none",
      ...(anyStroke ? { stroke: { widthMm: 0.3 } } : {}),
    },
    unsupported: [],
  };
}
