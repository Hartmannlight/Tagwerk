// Quick print design = quick format document + toolbar modifications (spec 10.2: "internally a LabelDocument").
import {
  QUICK_FORMATS,
  type FrameNode,
  type LabelDocument,
  type LabelNode,
  type QuickFormat,
} from "@tagwerk/label-format";

export interface QuickStyle {
  bold: boolean;
  align: "left" | "center" | "right" | null;
  border: boolean;
  invert: boolean;
  date: boolean;
  /** cable flags: side B upright instead of upside down (user feedback 2026-12-06) */
  flagUpright: boolean;
  /** cable flags: text turned 90° clockwise */
  flagRotate: boolean;
}

export const DEFAULT_STYLE: QuickStyle = {
  bold: false,
  align: null,
  border: false,
  invert: false,
  date: false,
  flagUpright: false,
  flagRotate: false,
};

export const isDefaultStyle = (s: QuickStyle) =>
  !s.bold && s.align === null && !s.border && !s.invert && !s.date && !s.flagUpright && !s.flagRotate;

export function quickFormat(id: string): QuickFormat {
  return QUICK_FORMATS.find((q) => q.id === id) ?? QUICK_FORMATS[0]!;
}

function mapText(n: LabelNode, fn: (t: Extract<LabelNode, { type: "text" }>) => LabelNode): LabelNode {
  if (n.type === "text") return fn(n);
  if (n.type === "frame") return { ...n, children: n.children.map((c) => mapText(c, fn)) };
  if (n.type === "cableFlag") return { ...n, face: mapText(n.face, fn) as FrameNode };
  return n;
}

function mapFlags(n: LabelNode, fn: (f: Extract<LabelNode, { type: "cableFlag" }>) => LabelNode): LabelNode {
  if (n.type === "cableFlag") return fn(n);
  if (n.type === "frame") return { ...n, children: n.children.map((c) => mapFlags(c, fn)) };
  return n;
}

/** Cable flag options: side B upright or upside down, text turned 90° clockwise (QR stays upright). */
export function flagOptions(root: FrameNode, upright: boolean, rotate: boolean): FrameNode {
  return mapFlags(root, (f) => ({
    ...f,
    ...(upright ? { faceBRotation: 0 as const } : {}),
    ...(rotate ? { face: mapText(f.face, (t) => ({ ...t, rotation: 90 })) as FrameNode } : {}),
  })) as FrameNode;
}

/** Applies the toolbar to a quick format. Unmodified formats are printed by template reference instead (see buildPrintBody). */
export function styledDocument(qf: QuickFormat, s: QuickStyle): LabelDocument {
  const base = structuredClone(qf.document);
  if (isDefaultStyle(s)) return base;
  const page = base.pages[0]!;
  let root: FrameNode = flagOptions(page.root, s.flagUpright, s.flagRotate);
  root = mapText(root, (t) => ({
    ...t,
    ...(s.align ? { alignH: s.align } : {}),
    ...(s.bold
      ? { style: { ...(t.style ?? {}), font: { ...(t.style?.font ?? { family: "Inter" }), weight: 700 } } }
      : {}),
  })) as FrameNode;
  if (s.date || s.border || s.invert) {
    const inner: FrameNode = {
      ...root,
      id: "qf_inner",
      padding: s.border ? 1 : root.padding,
      flex: { grow: 1, shrink: 1, basis: 0 },
    };
    const children: LabelNode[] = [inner];
    if (s.date) {
      children.push({
        id: "qf_date",
        type: "text",
        content: '{{today | date("DD.MM.YYYY")}}',
        style: { sizeMm: 2.6 },
        alignH: s.align ?? "center",
        maxLines: 1,
        fit: { mode: "shrink", minSizeMm: 1.5 },
        flex: { grow: 0, shrink: 0 },
      } as LabelNode);
    }
    root = {
      id: "root",
      type: "frame",
      padding: s.border ? 0.8 : 0,
      layout: { mode: "flow", direction: "column", align: "stretch", gap: 0.3 },
      ...(s.border ? { border: { widthMm: 0.5, radiusMm: 1.5 } } : {}),
      ...(s.invert ? { invert: true } : {}),
      children,
    } as FrameNode;
  }
  page.root = root;
  return base;
}

/** Data for the format's fields: the primary field gets the main text; others keep what the user typed. */
export function fieldData(
  qf: QuickFormat,
  text: string,
  extra: Record<string, string>,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const f of qf.document.fields ?? []) {
    if (f.type === "image") continue;
    const v = f.key === qf.primaryField ? text : extra[f.key];
    if (v !== undefined && v !== "") data[f.key] = v;
  }
  return data;
}

export function isMultiline(qf: QuickFormat): boolean {
  return (qf.document.fields ?? []).some((f) => f.key === qf.primaryField && f.type === "multiline");
}
