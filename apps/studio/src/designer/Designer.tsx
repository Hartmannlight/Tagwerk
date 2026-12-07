// Designer page (spec 10.4): /designer/new and /designer/:id.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Barcode,
  Circle,
  Columns2,
  Columns3,
  Grid2x2,
  Rows2,
  Rows3,
  Frame,
  Image as ImageIcon,
  Minus,
  MousePointer2,
  Printer as PrinterIcon,
  Redo2,
  Save,
  Square,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
  QrCode,
} from "lucide-react";
import {
  diffContract,
  parseDocument,
  previewSize,
  resolveSize,
  sampleData,
  type FontRef,
  type FrameNode,
  type LabelDocument,
  type LabelNode,
  type ResolvedSize,
} from "@tagwerk/label-format";
import type { FontRegistryEntry, LayoutEntry, RenderContext } from "@tagwerk/render";
import { ApiError, api, get, newIdempotencyKey, post, type FontEntry, type Job, type Me, type MediaProfile, type Printer } from "../lib/api.ts";
import { Button, Modal, Toggle } from "../components/ui.tsx";
import { useToasts } from "../lib/toast.ts";
import { previewClient, type PreviewResult } from "../preview/client.ts";
import { Canvas, CSS_PX_PER_MM, sidesOf } from "./Canvas.tsx";
import { fillCell, Inspector, type CellKind } from "./Inspector.tsx";
import { AssetsPanel, CableFlagWizard, ComponentsPanel, FieldsPanel, LayersPanel, useComponents } from "./Panels.tsx";
import { createNode, emptyDocument, find, freshId, gridNode, isEmptyFrame, placeFor, removeNode, reId, splitNode, walk } from "./doc.ts";
import { ensureFontsUploaded, listLocalFonts, loadLocalFace, localFontsSupported, uploadFile, type LocalFace } from "./fonts.ts";
import { useDesigner, type Tool } from "./store.ts";
import { importSvg } from "./svg.ts";
import "./i18n.ts";

interface TemplateDetail {
  id: string;
  name: string;
  kind: string;
  currentVersion: number;
  version: number;
  document: LabelDocument;
  updatedAt: string;
  recommendedMediaProfileIds: string[];
}

type DataMode = "sample" | "empty" | "custom";
let clipboard: LabelNode[] = [];

/**
 * Document as rendered in the editor: editor-hidden nodes are drawn as empty placeholders that keep their id,
 * placement and last measured size – hiding something in the layer tree must not reflow the label.
 */
function withoutHidden(doc: LabelDocument, hidden: Set<string>, sizes: Map<string, { w: number; h: number }>): LabelDocument {
  if (!hidden.size) return doc;
  const d = structuredClone(doc);
  for (const p of d.pages)
    walk(p.root, (n) => {
      if (n.type !== "frame") return;
      n.children = n.children.map((c): LabelNode => {
        if (!hidden.has(c.id)) return c;
        const s = sizes.get(c.id);
        const placeholder: FrameNode = { id: c.id, type: "frame", layout: { mode: "flow", direction: "column" }, children: [] };
        if (c.box) placeholder.box = c.box;
        else placeholder.flex = { ...(c.flex ?? {}), ...(s ? { minWidth: s.w, minHeight: s.h, maxWidth: s.w, maxHeight: s.h } : {}) };
        if (c.rotation) placeholder.rotation = c.rotation;
        return placeholder;
      });
    });
  return d;
}

export function DesignerPage({ templateId }: { templateId: string | null }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const nav = useNavigate();
  const toast = useToasts((s) => s.push);
  const me = qc.getQueryData<Me>(["me"]);

  // ------------------------------------------------------------------ loading
  const tpl = useQuery({
    queryKey: ["template", templateId],
    queryFn: () => get<TemplateDetail>(`/templates/${templateId}`),
    enabled: !!templateId,
  });
  const fontsQ = useQuery({ queryKey: ["fonts"], queryFn: () => get<{ items: FontEntry[] }>("/fonts"), staleTime: Infinity });
  const profiles = useQuery({ queryKey: ["media-profiles"], queryFn: () => get<{ items: MediaProfile[] }>("/media-profiles") });
  const printers = useQuery({ queryKey: ["printers"], queryFn: () => get<{ items: Printer[] }>("/printers") });
  const components = useComponents();
  const [localFonts, setLocalFonts] = useState<FontRegistryEntry[]>([]);
  const fonts = useMemo(() => [...((fontsQ.data?.items ?? []) as FontRegistryEntry[]), ...localFonts.filter((l) => !fontsQ.data?.items.some((f) => f.assetId === l.assetId))], [fontsQ.data, localFonts]);

  const doc = useDesigner((s) => s.doc);
  const revision = useDesigner((s) => s.revision);
  const savedRevision = useDesigner((s) => s.savedRevision);
  const selection = useDesigner((s) => s.selection);
  const tool = useDesigner((s) => s.tool);
  const pageIdx = useDesigner((s) => s.pageIdx);
  const [name, setName] = useState("");
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const [draftOffer, setDraftOffer] = useState<{ document: LabelDocument; updatedAt: string } | null>(null);
  const loadedFor = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (loadedFor.current === templateId) return;
    if (templateId && !tpl.data) return;
    loadedFor.current = templateId;
    const base = tpl.data?.document ?? emptyDocument();
    useDesigner.getState().load(structuredClone(base));
    setName(tpl.data?.name ?? t("des.untitled"));
    setBaseVersion(tpl.data?.currentVersion ?? null);
    // newer server draft → offer restore
    get<{ document: LabelDocument; updatedAt: string }>(`/drafts/${templateId ?? "new"}`)
      .then((d) => {
        if (!tpl.data || d.updatedAt > tpl.data.updatedAt) setDraftOffer(d);
      })
      .catch(() => undefined);
  }, [templateId, tpl.data, t]);

  // ------------------------------------------------------------------ autosave (2 s after the last change)
  useEffect(() => {
    if (!doc || revision === savedRevision || revision === 0) return;
    const h = setTimeout(() => {
      api("PUT", `/drafts/${templateId ?? "new"}`, { document: useDesigner.getState().doc, baseVersion }).catch(() => undefined);
    }, 2000);
    return () => clearTimeout(h);
  }, [doc, revision, savedRevision, templateId, baseVersion]);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      const s = useDesigner.getState();
      if (s.revision !== s.savedRevision) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  // ------------------------------------------------------------------ preview medium, data, rendering
  const [mediumId, setMediumId] = useState<string>("design");
  const [mono, setMono] = useState(false);
  const [zoom, setZoom] = useState(4);
  const [grid, setGrid] = useState(0.5);
  const [snap, setSnap] = useState(true);
  const [dataMode, setDataMode] = useState<DataMode>("sample");
  const [customData, setCustomData] = useState("{}");
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const sizesRef = useRef(new Map<string, { w: number; h: number }>());
  const [leftTab, setLeftTab] = useState<"layers" | "fields" | "components" | "assets">("layers");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const dpi = 203;

  const data = useMemo(() => {
    if (!doc) return {};
    if (dataMode === "empty") return {};
    if (dataMode === "custom") {
      try {
        return JSON.parse(customData) as Record<string, unknown>;
      } catch {
        return sampleData(doc);
      }
    }
    return sampleData(doc);
  }, [doc, dataMode, customData]);

  const size = useMemo<ResolvedSize | null>(() => {
    if (!doc) return null;
    try {
      const prof = profiles.data?.items.find((p) => p.id === mediumId);
      if (!prof) return previewSize(doc);
      const r = resolveSize(doc, { widthMm: prof.widthMm, lengthMm: prof.lengthMm }, "fit");
      return r.ok ? r.size : previewSize(doc);
    } catch {
      return null;
    }
  }, [doc, mediumId, profiles.data]);

  const compDocs = useQuery({
    queryKey: ["component-docs", JSON.stringify(doc ? componentRefs(doc) : [])],
    queryFn: async () => {
      const out: Record<string, LabelDocument> = {};
      const queue = doc ? componentRefs(doc) : [];
      while (queue.length) {
        const r = queue.shift()!;
        if (out[r]) continue;
        const [id, v] = r.split("@");
        try {
          const ver = await get<{ document: LabelDocument }>(`/templates/${id}/versions/${v}`);
          out[r] = ver.document;
          queue.push(...componentRefs(ver.document));
        } catch {
          /* engine reports component_missing */
        }
      }
      return out;
    },
    enabled: !!doc,
    staleTime: Infinity,
  });

  const renderDoc = useMemo(() => (doc ? withoutHidden(doc, hidden, sizesRef.current) : null), [doc, hidden]);
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1;
  useEffect(() => {
    if (!renderDoc || !size || !fontsQ.data) return;
    const ctx: Omit<RenderContext, "components"> = {
      size,
      dpi,
      locale: i18n.language === "en" ? "en" : "de",
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      builtins: {
        now: new Date().toISOString(),
        printer: { name: "" },
        media: { name: profiles.data?.items.find((p) => p.id === mediumId)?.name ?? "" },
        user: { name: me?.user.displayName || me?.user.username || "" },
        copy: { index: 1, count: 1 },
        record: { index: 1, count: 1 },
      },
    };
    const client = previewClient(fontsQ.data.items);
    let alive = true;
    client
      .render({ doc: renderDoc, data, ctx, components: compDocs.data, mode: mono ? "mono" : "gray", pxPerMm: mono ? undefined : CSS_PX_PER_MM * zoom * dpr })
      .then((r) => {
        if (!alive || !r) return;
        setPreview(r);
        setPreviewError(null);
      })
      .catch((e: Error) => alive && setPreviewError(e.message));
    return () => {
      alive = false;
    };
  }, [renderDoc, size, fontsQ.data, data, mono, zoom, dpr, i18n.language, me, compDocs.data, profiles.data, mediumId]);

  const layout = useMemo(() => new Map<string, LayoutEntry>((preview?.layout ?? []).map((e) => [e.nodeId, e])), [preview]);
  useEffect(() => {
    for (const e of layout.values()) if (!hidden.has(e.nodeId)) sizesRef.current.set(e.nodeId, { w: e.widthMm, h: e.heightMm });
  }, [layout, hidden]);
  const interactive = !!size && size.rotation === 0 && Math.abs(size.scale - 1) < 1e-6 && !mono;

  // ------------------------------------------------------------------ local fonts
  const [fontPicker, setFontPicker] = useState<((ref: FontRef) => void) | null>(null);
  const pickLocalFont = useCallback((apply?: (ref: FontRef) => void) => setFontPicker(() => apply ?? (() => undefined)), []);
  async function useLocalFace(face: LocalFace) {
    const { entry, bytes } = await loadLocalFace(face);
    previewClient(fontsQ.data?.items ?? []).addLocalFont(entry, bytes);
    setLocalFonts((l) => (l.some((x) => x.assetId === entry.assetId) ? l : [...l, entry]));
    fontPicker?.({ family: entry.family, weight: entry.weight, ...(entry.style === "italic" ? { style: "italic" } : {}), assetId: entry.assetId });
    setFontPicker(null);
  }

  // ------------------------------------------------------------------ editing commands
  const st = useDesigner.getState;
  const insertNode = useCallback((n: LabelNode) => {
    const s = st();
    const sel = s.selection[0] ? find(s.doc, s.selection[0]) : null;
    const targetId = sel?.node.type === "frame" ? sel.node.id : (sel?.parent?.id ?? s.doc.pages[s.pageIdx]!.root.id);
    s.apply((d) => {
      const f = find(d, targetId)!.node as FrameNode;
      placeFor(n, f.layout.mode, f.layout.mode === "absolute" ? { x: 2, y: 2, w: 20, h: n.type === "line" ? 0.5 : 8 } : null);
      f.children.push(n);
    });
    s.select([n.id]);
  }, [st]);

  /** Split the selection (or the page) into cells (user feedback: "das Label in Raster aufteilen"). */
  const split = useCallback((kind: "row" | "column" | "grid", count: number) => {
    const s = st();
    const target = s.selection[0] ?? s.doc.pages[s.pageIdx]!.root.id;
    let holder: string | null = null;
    s.apply((d) => {
      holder = kind === "grid" ? gridNode(d, target, count, count) : splitNode(d, target, kind, count);
    });
    // select the first empty cell so the next insert lands there
    const h = holder ? find(st().doc, holder)?.node : null;
    const first = h?.type === "frame" ? findEmpty(h) : null;
    if (first) s.select([first]);
  }, [st]);

  const deleteSelection = useCallback(() => {
    const s = st();
    const root = s.doc.pages[s.pageIdx]!.root.id;
    const ids = s.selection.filter((id) => id !== root);
    if (!ids.length) return;
    s.apply((d) => ids.forEach((id) => removeNode(d, id)));
    s.select([]);
  }, [st]);

  const copySelection = useCallback(() => {
    const s = st();
    clipboard = s.selection.map((id) => find(s.doc, id)?.node).filter(Boolean).map((n) => structuredClone(n!));
  }, [st]);

  const paste = useCallback((offset = 1) => {
    if (!clipboard.length) return;
    const s = st();
    const ids: string[] = [];
    const sel = s.selection[0] ? find(s.doc, s.selection[0]) : null;
    const targetId = sel?.parent?.id ?? s.doc.pages[s.pageIdx]!.root.id;
    s.apply((d) => {
      const f = find(d, targetId)!.node as FrameNode;
      for (const c of clipboard) {
        const n = reId(d, c);
        if (n.box && f.layout.mode === "absolute" && typeof n.box.x === "number" && typeof n.box.y === "number") n.box = { ...n.box, x: n.box.x + offset, y: n.box.y + offset };
        else placeFor(n, f.layout.mode, null);
        f.children.push(n);
        ids.push(n.id);
      }
    });
    s.select(ids);
  }, [st]);

  const group = useCallback(() => {
    const s = st();
    const locs = s.selection.map((id) => find(s.doc, id)).filter(Boolean);
    const parent = locs[0]?.parent;
    if (!parent || locs.some((l) => l!.parent?.id !== parent.id) || locs.length < 1) return;
    const pe = layout.get(parent.id);
    const es = locs.map((l) => layout.get(l!.node.id)).filter(Boolean) as LayoutEntry[];
    if (!pe || es.length !== locs.length) return;
    const [pt, , , pl] = sidesOf(parent.padding);
    const bw = parent.border?.widthMm ?? 0;
    const ox = pe.xMm + pl + bw;
    const oy = pe.yMm + pt + bw;
    const x0 = Math.min(...es.map((e) => e.xMm));
    const y0 = Math.min(...es.map((e) => e.yMm));
    const x1 = Math.max(...es.map((e) => e.xMm + e.widthMm));
    const y1 = Math.max(...es.map((e) => e.yMm + e.heightMm));
    let gid = "";
    s.apply((d) => {
      const p = find(d, parent.id)!.node as FrameNode;
      const idx = Math.min(...locs.map((l) => l!.index));
      const g: FrameNode = { id: freshId(d, "frame"), type: "frame", layout: { mode: "absolute" }, children: [] };
      for (const l of locs) {
        const n = removeNode(d, l!.node.id)!;
        const e = layout.get(n.id)!;
        placeFor(n, "absolute", { x: e.xMm - x0, y: e.yMm - y0, w: e.widthMm, h: e.heightMm });
        g.children.push(n);
      }
      placeFor(g, p.layout.mode, { x: x0 - ox, y: y0 - oy, w: x1 - x0, h: y1 - y0 }, p.layout.mode === "flow" ? p.layout.direction : "column");
      p.children.splice(Math.min(idx, p.children.length), 0, g);
      gid = g.id;
    });
    s.select([gid]);
  }, [st, layout]);

  const ungroup = useCallback(() => {
    const s = st();
    const loc = s.selection[0] ? find(s.doc, s.selection[0]) : null;
    if (!loc?.parent || loc.node.type !== "frame") return;
    const g = loc.node;
    const parent = loc.parent;
    const pe = layout.get(parent.id);
    const [pt, , , pl] = sidesOf(parent.padding);
    const bw = parent.border?.widthMm ?? 0;
    const ids = g.children.map((c) => c.id);
    s.apply((d) => {
      const p = find(d, parent.id)!.node as FrameNode;
      const at = p.children.findIndex((c) => c.id === g.id);
      const kids = (find(d, g.id)!.node as FrameNode).children;
      p.children.splice(at, 1);
      kids.forEach((c, i) => {
        const e = layout.get(c.id);
        placeFor(c, p.layout.mode, e && pe ? { x: e.xMm - pe.xMm - pl - bw, y: e.yMm - pe.yMm - pt - bw, w: e.widthMm, h: e.heightMm } : null, p.layout.mode === "flow" ? p.layout.direction : "column");
        p.children.splice(at + i, 0, c);
      });
    });
    s.select(ids);
  }, [st, layout]);

  const reorder = useCallback((dir: 1 | -1) => {
    const s = st();
    s.apply((d) => {
      for (const id of s.selection) {
        const l = find(d, id);
        if (!l?.parent) continue;
        const to = l.index + dir;
        if (to < 0 || to >= l.parent.children.length) continue;
        l.parent.children.splice(l.index, 1);
        l.parent.children.splice(to, 0, l.node);
      }
    });
  }, [st]);

  const nudge = useCallback((dx: number, dy: number) => {
    const s = st();
    s.apply((d) => {
      for (const id of s.selection) {
        const l = find(d, id);
        if (!l?.parent || l.parent.layout.mode !== "absolute" || !l.node.box || l.node.locked) continue;
        const b = l.node.box;
        if (typeof b.x === "number") b.x = Math.round((b.x + dx) * 100) / 100;
        if (typeof b.y === "number") b.y = Math.round((b.y + dy) * 100) / 100;
      }
    });
  }, [st]);

  // ------------------------------------------------------------------ save / conflict / contract
  const [saveDialog, setSaveDialog] = useState<null | { contract: ReturnType<typeof diffContract> | null; clients?: { id: string; name: string; lastUsedAt: string }[] }>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [changeNote, setChangeNote] = useState("");

  async function doSave(opts: { note?: string; force?: boolean } = {}) {
    const s = st();
    const parsed = parseDocument(s.doc);
    if (!parsed.ok) {
      toast({ tone: "error", title: t("des.invalidDocument", { msg: parsed.diagnostics[0]?.message ?? "" }) });
      return;
    }
    setSaving(true);
    try {
      const uploaded = await ensureFontsUploaded(s.doc);
      if (uploaded) await qc.invalidateQueries({ queryKey: ["fonts"] });
      if (!templateId) {
        const created = await post<TemplateDetail>("/templates", { name, document: s.doc, changeNote: opts.note || undefined });
        await api("DELETE", "/drafts/new").catch(() => undefined);
        s.markSaved();
        toast({ tone: "ok", title: t("des.saved", { v: 1 }) });
        await nav({ to: "/designer/$id", params: { id: created.id } });
        return;
      }
      let expected = baseVersion ?? 1;
      if (opts.force) expected = (await get<TemplateDetail>(`/templates/${templateId}`)).currentVersion;
      const res = await api<{ version: number }>("PUT", `/templates/${templateId}`, { document: s.doc, changeNote: opts.note || undefined, expectedVersion: expected });
      if (tpl.data && name !== tpl.data.name) await api("PATCH", `/templates/${templateId}`, { name });
      await api("DELETE", `/drafts/${templateId}`).catch(() => undefined);
      setBaseVersion(res.version);
      s.markSaved();
      void qc.invalidateQueries({ queryKey: ["templates"] });
      toast({ tone: "ok", title: t("des.saved", { v: res.version }) });
    } catch (e) {
      if (e instanceof ApiError && e.code === "version_conflict") setConflict(true);
      else toast({ tone: "error", title: (e as Error).message });
    } finally {
      setSaving(false);
      setSaveDialog(null);
      setChangeNote("");
    }
  }

  function requestSave() {
    const before = tpl.data?.document;
    const contract = before ? diffContract(before.fields, st().doc.fields) : null;
    if (contract?.changed) {
      setSaveDialog({ contract });
      if (templateId)
        get<{ items: { id: string; name: string; lastUsedAt: string }[] }>(`/templates/${templateId}/clients`)
          .then((r) => setSaveDialog((d) => (d ? { ...d, clients: r.items } : d)))
          .catch(() => undefined);
    } else void doSave();
  }

  async function saveAsCopy() {
    setConflict(false);
    try {
      const created = await post<TemplateDetail>("/templates", { name: `${name} (Kopie)`, document: st().doc });
      st().markSaved();
      await nav({ to: "/designer/$id", params: { id: created.id } });
    } catch (e) {
      toast({ tone: "error", title: (e as Error).message });
    }
  }

  // ------------------------------------------------------------------ test print
  const [testPrinter, setTestPrinter] = useState<string>("");
  async function testPrint() {
    const s = st();
    const printer = testPrinter || me?.user.defaultPrinterId || printers.data?.items[0]?.id;
    if (!printer) return;
    try {
      await ensureFontsUploaded(s.doc);
      const job = await post<Job>("/print", { document: s.doc, data, printer, source: "studio", title: `${name} (Test)` }, { "Idempotency-Key": newIdempotencyKey() });
      toast({ tone: "ok", title: t("des.testPrinted", { state: job.state }) });
    } catch (e) {
      toast({ tone: "error", title: (e as Error).message });
    }
  }

  // ------------------------------------------------------------------ insert: images, svg
  const fileRef = useRef<HTMLInputElement>(null);
  async function insertFile(file: File) {
    try {
      if (file.type === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg")) {
        const text = await file.text();
        const r = importSvg(text);
        if (r.node) {
          insertNode({ ...r.node, id: freshId(st().doc, "path") } as LabelNode);
          return;
        }
        toast({ tone: "info", title: t("des.svgRaster", { what: r.unsupported.join(", ") }) });
        const png = await rasterizeSvg(text);
        const up = await uploadFile(png, "import.png");
        insertNode(createNode(st().doc, "image", { source: { assetId: up.assetId } } as Partial<LabelNode>));
        return;
      }
      const up = await uploadFile(file, file.name);
      insertNode(createNode(st().doc, "image", { source: { assetId: up.assetId } } as Partial<LabelNode>));
    } catch (e) {
      toast({ tone: "error", title: (e as Error).message });
    }
  }
  const [cableOpen, setCableOpen] = useState(false);

  // ------------------------------------------------------------------ keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = target.closest("input, textarea, select, [contenteditable=true]");
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === "s") {
        e.preventDefault();
        requestSave();
        return;
      }
      if (mod && k === "p") {
        e.preventDefault();
        void testPrint();
        return;
      }
      if (typing) return;
      const s = st();
      if (mod && k === "z" && !e.shiftKey) return void (e.preventDefault(), s.undo());
      if (mod && ((k === "z" && e.shiftKey) || k === "y")) return void (e.preventDefault(), s.redo());
      if (mod && k === "c") return copySelection();
      if (mod && k === "x") return void (copySelection(), deleteSelection());
      if (mod && k === "v") return void (e.preventDefault(), paste());
      if (mod && k === "d") return void (e.preventDefault(), copySelection(), paste());
      if (mod && k === "a") {
        e.preventDefault();
        const root = s.doc.pages[s.pageIdx]!.root;
        return s.select(root.children.map((c) => c.id));
      }
      if (mod && k === "g") return void (e.preventDefault(), e.shiftKey ? ungroup() : group());
      if (mod && e.key === "]") return void (e.preventDefault(), reorder(1));
      if (mod && e.key === "[") return void (e.preventDefault(), reorder(-1));
      if (mod && k === "0") return void (e.preventDefault(), setZoom(fitZoom()));
      if (mod && k === "1") return void (e.preventDefault(), setZoom(1));
      if (e.key === "Delete" || e.key === "Backspace") return void (e.preventDefault(), deleteSelection());
      if (e.key === "Escape") return void (s.tool !== "select" ? s.setTool("select") : s.select([]));
      if (e.key.startsWith("Arrow")) {
        e.preventDefault();
        const step = e.shiftKey ? 1 : 0.1;
        return nudge(e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0, e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0);
      }
      if (mod) return;
      // h/v: split the selection (or the page) by a horizontal / vertical line; with Shift into three
      if (k === "h" || k === "v") return void (e.preventDefault(), split(k === "h" ? "column" : "row", e.shiftKey ? 3 : 2));
      if (k === "g") return void (e.preventDefault(), split("grid", 2));
      // a tool key on a selected empty cell fills it right away (old LabelArchitect habit, feedback 2026-12-06)
      const cellKinds: Record<string, CellKind> = { t: "text", q: "qr", b: "barcode", i: "image", l: "line" };
      const sel = s.selection.length === 1 ? find(s.doc, s.selection[0]!)?.node : undefined;
      if (cellKinds[k] && isEmptyFrame(sel)) return void (e.preventDefault(), fillCell(sel.id, cellKinds[k]!, t));
      const tools: Record<string, Tool> = { t: "text", q: "qr", b: "barcode", i: "image", r: "rect", e: "ellipse", l: "line", f: "frame" };
      if (tools[k]) s.setTool(tools[k]!);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const areaRef = useRef<HTMLDivElement>(null);
  const fitZoom = () => {
    const el = areaRef.current;
    const pm = preview?.pagesMm[pageIdx];
    if (!el || !pm) return 4;
    return Math.max(0.5, Math.min(16, Math.floor(Math.min((el.clientWidth - 48) / (pm.widthMm * CSS_PX_PER_MM), (el.clientHeight - 48) / (pm.heightMm * CSS_PX_PER_MM)) * 4) / 4));
  };
  // fit once when the first preview of a template arrives
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    const key = templateId ?? "new";
    if (!preview || fitted.current === key) return;
    fitted.current = key;
    setZoom(fitZoom());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, templateId]);

  if (!doc || (templateId && tpl.isLoading)) return <div className="p-6 text-sm text-zinc-500">{t("common.loading")}</div>;
  if (tpl.error) return <div className="p-6 text-sm text-red-600">{(tpl.error as Error).message}</div>;
  const dirty = revision !== savedRevision;
  const diags = preview?.diagnostics ?? [];
  const toolBtn = (tl: Tool, icon: React.ReactNode, key: string) => (
    <Toggle pressed={tool === tl} onPressedChange={() => st().setTool(tl)} label={`${t(`des.tool.${tl}`)} (${key})`}>
      {icon}
    </Toggle>
  );

  return (
    <div className="flex h-[calc(100vh-0px)] flex-col">
      {/* top bar */}
      <div className="flex flex-wrap items-center gap-1 border-b border-zinc-200 bg-white px-2 py-1.5 dark:border-zinc-800 dark:bg-zinc-900">
        <Link to="/templates" className="px-1 text-sm text-zinc-500 hover:underline">{t("tpl.library")}</Link>
        <span className="text-zinc-300">/</span>
        <input aria-label={t("des.name")} className="w-48 rounded border border-transparent px-1.5 py-1 text-sm font-semibold hover:border-zinc-300 dark:bg-transparent" value={name} onChange={(e) => { setName(e.target.value); }} />
        {dirty && <span className="text-xs text-amber-600" title={t("des.unsaved")}>●</span>}
        <Button variant="primary" onClick={requestSave} disabled={saving} title="Strg+S"><Save size={14} /> {t("common.save")}</Button>
        <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
        <Button variant="ghost" aria-label={t("des.undo")} title={`${t("des.undo")} (Strg+Z)`} onClick={() => st().undo()}><Undo2 size={14} /></Button>
        <Button variant="ghost" aria-label={t("des.redo")} title={`${t("des.redo")} (Strg+Y)`} onClick={() => st().redo()}><Redo2 size={14} /></Button>
        <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
        {toolBtn("select", <MousePointer2 size={14} />, "Esc")}
        {toolBtn("text", <Type size={14} />, "T")}
        {toolBtn("qr", <QrCode size={14} />, "Q")}
        {toolBtn("barcode", <Barcode size={14} />, "B")}
        {toolBtn("rect", <Square size={14} />, "R")}
        {toolBtn("ellipse", <Circle size={14} />, "E")}
        {toolBtn("line", <Minus size={14} />, "L")}
        {toolBtn("frame", <Frame size={14} />, "F")}
        <Button variant="ghost" title={t("des.insertImage")} aria-label={t("des.insertImage")} onClick={() => fileRef.current?.click()}><ImageIcon size={14} /></Button>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml,.svg" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void insertFile(f); e.target.value = ""; }} />
        <select aria-label={t("des.insertMore")} className="rounded border border-zinc-300 bg-white px-1 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900" value="" onChange={(e) => {
          const v = e.target.value;
          if (v === "table") insertNode(createNode(st().doc, "table"));
          if (v === "cable") setCableOpen(true);
          if (v === "page") st().apply((d) => void d.pages.push({ id: `p${d.pages.length + 1}`, root: { id: freshId(d, "frame"), type: "frame", padding: 1.5, layout: { mode: "flow", direction: "column" }, children: [] } }));
        }}>
          <option value="">{t("des.insertMore")}</option>
          <option value="table">{t("des.type.table")}</option>
          <option value="cable">{t("des.cableWizard")}</option>
          <option value="page">{t("des.addPage")}</option>
        </select>
        <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
        <span className="hidden text-xs text-zinc-500 xl:inline">{t("des.split")}</span>
        <Button variant="ghost" className="px-1.5" title={t("des.splitCols", { n: 2 }) + " (V)"} aria-label={t("des.splitCols", { n: 2 })} onClick={() => split("row", 2)}><Columns2 size={14} /></Button>
        <Button variant="ghost" className="px-1.5" title={t("des.splitCols", { n: 3 }) + " (⇧V)"} aria-label={t("des.splitCols", { n: 3 })} onClick={() => split("row", 3)}><Columns3 size={14} /></Button>
        <Button variant="ghost" className="px-1.5" title={t("des.splitRows", { n: 2 }) + " (H)"} aria-label={t("des.splitRows", { n: 2 })} onClick={() => split("column", 2)}><Rows2 size={14} /></Button>
        <Button variant="ghost" className="px-1.5" title={t("des.splitRows", { n: 3 }) + " (⇧H)"} aria-label={t("des.splitRows", { n: 3 })} onClick={() => split("column", 3)}><Rows3 size={14} /></Button>
        <Button variant="ghost" className="px-1.5" title={t("des.splitGrid") + " (G)"} aria-label={t("des.splitGrid")} onClick={() => split("grid", 2)}><Grid2x2 size={14} /></Button>
        <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
        <Button variant="ghost" aria-label={t("des.zoomOut")} onClick={() => setZoom((z) => Math.max(0.5, z / 1.25))}><ZoomOut size={14} /></Button>
        <button type="button" className="w-12 text-xs tabular-nums" title="Strg+0" onClick={() => setZoom(fitZoom())}>{Math.round(zoom * 100)} %</button>
        <Button variant="ghost" aria-label={t("des.zoomIn")} onClick={() => setZoom((z) => Math.min(16, z * 1.25))}><ZoomIn size={14} /></Button>
        <Toggle pressed={mono} onPressedChange={setMono} label={t("des.printView")}>1-Bit</Toggle>
        <select aria-label={t("des.previewMedium")} className="rounded border border-zinc-300 bg-white px-1 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900" value={mediumId} onChange={(e) => setMediumId(e.target.value)}>
          <option value="design">{t("des.designSize")}</option>
          {(profiles.data?.items ?? []).filter((p) => !p.archived).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <div className="ml-auto flex items-center gap-1">
          <select aria-label={t("des.testPrinter")} className="max-w-36 rounded border border-zinc-300 bg-white px-1 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900" value={testPrinter} onChange={(e) => setTestPrinter(e.target.value)}>
            <option value="">{t("des.defaultPrinter")}</option>
            {(printers.data?.items ?? []).filter((p) => p.adopted).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <Button onClick={() => void testPrint()} title="Strg+P"><PrinterIcon size={14} /> {t("des.testPrint")}</Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* left */}
        <aside className="hidden w-64 shrink-0 flex-col border-r border-zinc-200 bg-white lg:flex dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex border-b border-zinc-200 text-xs dark:border-zinc-800" role="tablist">
            {(["layers", "fields", "components", "assets"] as const).map((tab) => (
              <button key={tab} type="button" role="tab" aria-selected={leftTab === tab} className={`flex-1 px-1 py-2 ${leftTab === tab ? "border-b-2 border-blue-600 font-semibold" : "text-zinc-500"}`} onClick={() => setLeftTab(tab)}>
                {t(`des.tab.${tab}`)}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {leftTab === "layers" && <LayersPanel layout={layout} hidden={hidden} setHidden={setHidden} />}
            {leftTab === "fields" && <FieldsPanel />}
            {leftTab === "components" && <ComponentsPanel components={(components.data ?? []).filter((c) => c.id !== templateId)} layout={layout} />}
            {leftTab === "assets" && <AssetsPanel fonts={fonts} onFontsChanged={() => void qc.invalidateQueries({ queryKey: ["fonts"] }).then(() => previewClient([]).setFonts(qc.getQueryData<{ items: FontEntry[] }>(["fonts"])?.items ?? []))} onPickLocalFont={() => pickLocalFont()} />}
          </div>
          {doc.pages.length > 1 && (
            <div className="flex gap-1 border-t border-zinc-200 p-1 dark:border-zinc-800">
              {doc.pages.map((p, i) => (
                <button key={p.id} type="button" className={`rounded px-2 py-0.5 text-xs ${i === pageIdx ? "bg-blue-600 text-white" : "bg-zinc-100 dark:bg-zinc-800"}`} onClick={() => st().setPage(i)}>{p.name ?? `${i + 1}`}</button>
              ))}
            </div>
          )}
        </aside>

        {/* centre */}
        <main className="flex min-w-0 flex-1 flex-col">
          <div ref={areaRef} className="relative min-h-0 flex-1 overflow-auto bg-zinc-100 p-6 dark:bg-zinc-950">
            <div className="mx-auto w-fit">
              <Canvas preview={preview} zoom={zoom} grid={grid} snap={snap} interactive={interactive} />
            </div>
            {!interactive && preview && <p className="mt-2 text-center text-xs text-zinc-500">{mono ? t("des.monoReadOnly") : t("des.rotatedReadOnly")}</p>}
            {previewError && <p className="mt-2 text-center text-xs text-red-600">{previewError}</p>}
            <p className="mt-6 text-center text-xs text-zinc-500 lg:hidden">{t("des.smallScreen")}</p>
          </div>
          {/* bottom bar: diagnostics + data */}
          <div className="flex flex-wrap items-center gap-2 border-t border-zinc-200 bg-white px-2 py-1 text-xs dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex min-w-0 flex-1 flex-wrap gap-1" aria-live="polite">
              {diags.length === 0 ? (
                <span className="text-emerald-600">{t("des.noDiagnostics")}</span>
              ) : (
                diags.slice(0, 8).map((d, i) => (
                  <button key={i} type="button" className={`truncate rounded px-1.5 py-0.5 ${d.severity === "error" ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200" : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"}`} onClick={() => d.nodeId && st().select([d.nodeId])} title={d.code}>
                    {d.message}
                  </button>
                ))
              )}
            </div>
            <label className="flex items-center gap-1">{t("des.grid")}
              <select className="rounded border border-zinc-300 px-1 dark:border-zinc-700 dark:bg-zinc-900" value={String(grid)} onChange={(e) => setGrid(Number(e.target.value))}>
                {[0.1, 0.25, 0.5, 1, 2].map((g) => <option key={g} value={g}>{g} mm</option>)}
              </select>
            </label>
            <label className="flex items-center gap-1"><input type="checkbox" checked={snap} onChange={(e) => setSnap(e.target.checked)} /> {t("des.snap")}</label>
            <select aria-label={t("des.dataMode")} className="rounded border border-zinc-300 px-1 dark:border-zinc-700 dark:bg-zinc-900" value={dataMode} onChange={(e) => setDataMode(e.target.value as DataMode)}>
              <option value="sample">{t("des.data.sample")}</option>
              <option value="empty">{t("des.data.empty")}</option>
              <option value="custom">{t("des.data.custom")}</option>
            </select>
            {dataMode === "custom" && <input aria-label={t("des.data.custom")} className="w-64 rounded border border-zinc-300 px-1 font-mono dark:border-zinc-700 dark:bg-zinc-900" value={customData} onChange={(e) => setCustomData(e.target.value)} />}
            {preview && <span className="text-zinc-400 tabular-nums" data-testid="designer-ms">{preview.ms} ms</span>}
          </div>
        </main>

        {/* right */}
        <aside className="hidden w-72 shrink-0 overflow-y-auto border-l border-zinc-200 bg-white lg:block dark:border-zinc-800 dark:bg-zinc-900">
          <Inspector layout={layout} fonts={fonts} components={components.data ?? []} onPickLocalFont={(apply) => pickLocalFont(apply)} />
        </aside>
      </div>

      {/* dialogs */}
      <CableFlagWizard open={cableOpen} onClose={() => setCableOpen(false)} />
      {fontPicker && <LocalFontDialog onClose={() => setFontPicker(null)} onPick={(f) => void useLocalFace(f)} />}
      <Modal open={!!draftOffer} title={t("des.draftTitle")} onOpenChange={(v) => !v && setDraftOffer(null)}>
        <p className="text-sm">{t("des.draftText", { at: draftOffer ? new Date(draftOffer.updatedAt).toLocaleString() : "" })}</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => { setDraftOffer(null); void api("DELETE", `/drafts/${templateId ?? "new"}`).catch(() => undefined); }}>{t("des.draftDiscard")}</Button>
          <Button variant="primary" onClick={() => { st().load(draftOffer!.document); st().apply(() => undefined); setDraftOffer(null); }}>{t("des.draftRestore")}</Button>
        </div>
      </Modal>
      <Modal open={!!saveDialog} title={t("des.contractTitle")} onOpenChange={(v) => !v && setSaveDialog(null)}>
        {saveDialog?.contract && (
          <div className="space-y-2 text-sm">
            <p>{t("des.contractText")}</p>
            <ul className="list-disc pl-5 text-xs">
              {saveDialog.contract.added.map((k) => <li key={`a${k}`}>{t("des.contractAdded", { key: k })}</li>)}
              {saveDialog.contract.removed.map((k) => <li key={`r${k}`}>{t("des.contractRemoved", { key: k })}</li>)}
              {saveDialog.contract.typeChanged.map((k) => <li key={`c${k}`}>{t("des.contractChanged", { key: k })}</li>)}
              {saveDialog.contract.newlyRequired.filter((k) => !saveDialog.contract!.added.includes(k)).map((k) => <li key={`q${k}`}>{t("des.contractRequired", { key: k })}</li>)}
            </ul>
            {!!saveDialog.clients?.length && (
              <div className="rounded-md bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                <p className="font-medium">{t("des.contractClients")}</p>
                <ul className="mt-1 list-disc pl-5">
                  {saveDialog.clients.map((c) => (
                    <li key={c.id}>{t("des.contractClient", { name: c.name, at: new Date(c.lastUsedAt).toLocaleDateString(i18n.language) })}</li>
                  ))}
                </ul>
              </div>
            )}
            <textarea className="w-full rounded border border-zinc-300 p-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" rows={2} placeholder={t("des.changeNote")} aria-label={t("des.changeNote")} value={changeNote} onChange={(e) => setChangeNote(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button onClick={() => setSaveDialog(null)}>{t("common.cancel")}</Button>
              <Button variant="primary" disabled={!changeNote.trim() || saving} onClick={() => void doSave({ note: changeNote.trim() })}>{t("common.save")}</Button>
            </div>
          </div>
        )}
      </Modal>
      <Modal open={conflict} title={t("des.conflictTitle")} onOpenChange={(v) => !v && setConflict(false)}>
        <p className="text-sm">{t("des.conflictText")}</p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button onClick={() => { setConflict(false); loadedFor.current = undefined; void qc.invalidateQueries({ queryKey: ["template", templateId] }); }}>{t("des.conflictDiscard")}</Button>
          <Button onClick={() => void saveAsCopy()}>{t("des.conflictCopy")}</Button>
          <Button variant="primary" onClick={() => { setConflict(false); void doSave({ force: true }); }}>{t("des.conflictOverwrite")}</Button>
        </div>
      </Modal>
    </div>
  );
}

function componentRefs(doc: LabelDocument): string[] {
  const out: string[] = [];
  for (const p of doc.pages) walk(p.root, (n) => n.type === "component" && out.push(`${n.componentId}@${n.version}`));
  return out;
}

async function rasterizeSvg(text: string): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error("SVG konnte nicht geladen werden"));
      img.src = url;
    });
    const scale = Math.min(4, 2000 / Math.max(img.width || 300, img.height || 300));
    const c = document.createElement("canvas");
    c.width = Math.round((img.width || 300) * scale);
    c.height = Math.round((img.height || 300) * scale);
    const g = c.getContext("2d")!;
    g.fillStyle = "white";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("PNG"))), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

function LocalFontDialog({ onClose, onPick }: { onClose(): void; onPick(f: LocalFace): void }) {
  const { t } = useTranslation();
  const [faces, setFaces] = useState<LocalFace[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [ack, setAck] = useState(() => localStorage.getItem("tagwerk.localFontNotice") === "1");
  useEffect(() => {
    if (!localFontsSupported()) return;
    listLocalFonts().then(setFaces).catch((e: Error) => setErr(e.message));
  }, []);
  const shown = (faces ?? []).filter((f) => `${f.family} ${f.style}`.toLowerCase().includes(q.toLowerCase())).slice(0, 200);
  return (
    <Modal open title={t("des.localFonts")} onOpenChange={(v) => !v && onClose()}>
      {!localFontsSupported() ? (
        <p className="text-sm">{t("des.noLocalFontApi")}</p>
      ) : !ack ? (
        <div className="space-y-3 text-sm">
          <p>{t("des.localFontNotice")}</p>
          <Button variant="primary" onClick={() => { localStorage.setItem("tagwerk.localFontNotice", "1"); setAck(true); }}>{t("des.understood")}</Button>
        </div>
      ) : (
        <div className="space-y-2">
          <input autoFocus className="w-full rounded border border-zinc-300 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-900" placeholder={t("des.search")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t("des.search")} />
          {err && <p className="text-sm text-red-600">{err}</p>}
          {!faces && !err && <p className="text-sm text-zinc-500">{t("common.loading")}</p>}
          <ul className="max-h-80 overflow-y-auto">
            {shown.map((f) => (
              <li key={f.postscriptName}>
                <button type="button" className="w-full rounded px-2 py-1 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => onPick(f)}>
                  <span style={{ fontFamily: `"${f.family}"` }} className="text-base">{f.family}</span>
                  <span className="ml-2 text-xs text-zinc-500">{f.style}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}

/** first empty frame in a subtree (depth first) */
function findEmpty(f: FrameNode): string | null {
  if (f.children.length === 0) return f.id;
  for (const c of f.children) if (c.type === "frame") {
    const r = findEmpty(c);
    if (r) return r;
  }
  return null;
}
