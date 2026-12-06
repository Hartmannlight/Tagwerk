// Inspector (spec 10.4 "Rechts"): properties of the selected node, or of the document when nothing is selected.
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpCircle, Type } from "lucide-react";
import type {
  AbsBox,
  BarcodeNode,
  CableFlagNode,
  ComponentNode,
  DitherMode,
  FieldDef,
  FontRef,
  FrameNode,
  ImageNode,
  LabelDocument,
  LabelNode,
  LineNode,
  ShapeNode,
  Symbology,
  TableNode,
  TextNode,
} from "@tagwerk/label-format";
import type { FontRegistryEntry, LayoutEntry } from "@tagwerk/render";
import { Check, Len, Num, Row, Section, Sel, Txt } from "./controls.tsx";
import { find, placeFor, referencedFields } from "./doc.ts";
import { sidesOf } from "./Canvas.tsx";
import { useDesigner } from "./store.ts";
import { uploadFile } from "./fonts.ts";

const SYMS: Symbology[] = ["qr", "datamatrix", "code128", "gs1-128", "ean13", "ean8", "upca", "code39", "pdf417", "aztec"];
const DITHERS: DitherMode[] = ["threshold", "floyd-steinberg", "atkinson", "ordered"];
export const BUILTINS = ["today", "now", "printer.name", "media.name", "user.name", "copy.index", "copy.count", "record.index", "record.count", "job.id", "label.widthMm", "label.heightMm"];

export interface ComponentInfo {
  id: string;
  name: string;
  currentVersion: number;
  fields: FieldDef[];
}

interface Props {
  layout: Map<string, LayoutEntry>;
  fonts: FontRegistryEntry[];
  components: ComponentInfo[];
  onPickLocalFont(apply: (ref: FontRef) => void): void;
}

/** Mutates the selected node (id-stable). */
function useEdit(id: string) {
  return (fn: (n: LabelNode, doc: LabelDocument) => void) =>
    useDesigner.getState().apply((d) => {
      const at = find(d, id);
      if (at) fn(at.node, d);
    });
}

export function Inspector(p: Props) {
  const { t } = useTranslation();
  const doc = useDesigner((s) => s.doc);
  const selection = useDesigner((s) => s.selection);
  if (selection.length === 0) return <DocumentPanel />;
  if (selection.length > 1)
    return (
      <div className="p-3 text-xs text-zinc-500">
        {t("des.multi", { count: selection.length })}
        <AlignTools layout={p.layout} />
      </div>
    );
  const loc = find(doc, selection[0]!);
  if (!loc) return null;
  return <NodePanel key={loc.node.id} node={loc.node} parent={loc.parent} {...p} />;
}

function NodePanel({ node, parent, layout, fonts, components, onPickLocalFont }: Props & { node: LabelNode; parent: FrameNode | null }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  return (
    <div className="text-xs">
      <Section title={t(`des.type.${node.type}`)}>
        <Row label={t("des.name")}>
          <Txt value={node.name ?? ""} placeholder={node.id} onChange={(v) => edit((n) => void (v ? (n.name = v) : delete n.name))} />
        </Row>
        <div className="flex flex-wrap gap-3 pt-1">
          <Check checked={!!node.locked} label={t("des.locked")} onChange={(v) => edit((n) => void (v ? (n.locked = true) : delete n.locked))} />
          <Check checked={!!node.invert} label={t("des.invert")} onChange={(v) => edit((n) => void (v ? (n.invert = true) : delete n.invert))} />
        </div>
      </Section>
      {parent && <Placement node={node} parent={parent} layout={layout} />}
      {node.type === "frame" && <FramePanel node={node} layout={layout} />}
      {node.type === "text" && <TextPanel node={node} fonts={fonts} onPickLocalFont={onPickLocalFont} />}
      {node.type === "barcode" && <BarcodePanel node={node} />}
      {node.type === "image" && <ImagePanel node={node} />}
      {node.type === "shape" && <ShapePanel node={node} />}
      {node.type === "line" && <LinePanel node={node} />}
      {node.type === "table" && <TablePanel node={node} />}
      {node.type === "component" && <ComponentPanel node={node} components={components} />}
      {node.type === "cableFlag" && <CableFlagPanel node={node} />}
      <VisibilityPanel node={node} />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ placement

function Placement({ node, parent, layout }: { node: LabelNode; parent: FrameNode; layout: Map<string, LayoutEntry> }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  if (parent.layout.mode === "absolute") {
    const b: AbsBox = node.box ?? { x: 0, y: 0, width: 10, height: 10 };
    const setB = (k: keyof AbsBox, v: unknown) =>
      edit((n) => {
        n.box = { ...(n.box ?? b), [k]: v } as AbsBox;
      });
    const ax = b.anchorX ?? "left";
    const ay = b.anchorY ?? "top";
    return (
      <Section title={t("des.position")}>
        <div className="pair grid grid-cols-2 gap-1.5">
          <Row label="X"><Len ariaLabel="X" value={b.x} onChange={(v) => setB("x", v ?? 0)} /></Row>
          <Row label="Y"><Len ariaLabel="Y" value={b.y} onChange={(v) => setB("y", v ?? 0)} /></Row>
          <Row label={t("des.width")}><Len ariaLabel={t("des.width")} value={b.width} onChange={(v) => setB("width", v ?? 1)} /></Row>
          <Row label={t("des.height")}><Len ariaLabel={t("des.height")} value={b.height} onChange={(v) => setB("height", v ?? 1)} /></Row>
        </div>
        <Row label={t("des.anchor")}>
          <div className="grid w-fit grid-cols-3 gap-0.5" role="radiogroup" aria-label={t("des.anchor")}>
            {(["top", "middle", "bottom"] as const).map((y) =>
              (["left", "center", "right"] as const).map((x) => (
                <button
                  key={`${x}${y}`}
                  type="button"
                  aria-label={`${x} ${y}`}
                  aria-checked={ax === x && ay === y}
                  role="radio"
                  onClick={() => edit((n) => {
                    // keep the visual position: convert the anchor point
                    const g = layout.get(n.id);
                    const pe = layout.get(parent.id);
                    const box = { ...(n.box ?? b), anchorX: x, anchorY: y } as AbsBox;
                    if (g && pe && typeof box.x === "number" && typeof box.y === "number") {
                      const [pt, , , pl] = sidesOf(parent.padding);
                      const bw = parent.border?.widthMm ?? 0;
                      const left = g.xMm - pe.xMm - pl - bw;
                      const top = g.yMm - pe.yMm - pt - bw;
                      box.x = Math.round((left + (x === "center" ? g.widthMm / 2 : x === "right" ? g.widthMm : 0)) * 100) / 100;
                      box.y = Math.round((top + (y === "middle" ? g.heightMm / 2 : y === "bottom" ? g.heightMm : 0)) * 100) / 100;
                    }
                    n.box = box;
                  })}
                  className={`size-3.5 rounded-sm border ${ax === x && ay === y ? "border-blue-600 bg-blue-600" : "border-zinc-400"}`}
                />
              )),
            )}
          </div>
        </Row>
        <Row label={t("des.rotation")}>
          <Num value={node.rotation} step={1} suffix="°" onChange={(v) => edit((n) => void (v ? (n.rotation = v) : delete n.rotation))} />
        </Row>
      </Section>
    );
  }
  const f = node.flex ?? {};
  const setF = (k: string, v: unknown) =>
    edit((n) => {
      const nf = { ...(n.flex ?? {}), [k]: v } as Record<string, unknown>;
      if (v === undefined) delete nf[k];
      n.flex = nf;
      if (!Object.keys(nf).length) delete n.flex;
    });
  return (
    <Section title={t("des.flowItem")}>
      <Check checked={(f.grow ?? 0) > 0} label={t("des.grow")} onChange={(v) => setF("grow", v ? 1 : undefined)} />
      <div className="pair grid grid-cols-2 gap-1.5">
        <Row label={t("des.basis")} title={t("des.basisHint")}>
          <Len value={f.basis === "auto" ? undefined : f.basis} onChange={(v) => setF("basis", v)} />
        </Row>
        <Row label={t("des.aspect")}><Num value={f.aspectRatio} step={0.1} onChange={(v) => setF("aspectRatio", v)} /></Row>
        <Row label="Min W"><Len value={f.minWidth} onChange={(v) => setF("minWidth", v)} /></Row>
        <Row label="Max W"><Len value={f.maxWidth} onChange={(v) => setF("maxWidth", v)} /></Row>
        <Row label="Min H"><Len value={f.minHeight} onChange={(v) => setF("minHeight", v)} /></Row>
        <Row label="Max H"><Len value={f.maxHeight} onChange={(v) => setF("maxHeight", v)} /></Row>
      </div>
      <Row label={t("des.alignSelf")}>
        <Sel value={f.alignSelf ?? "auto"} options={["auto", "start", "center", "end", "stretch"]} onChange={(v) => setF("alignSelf", v === "auto" ? undefined : v)} />
      </Row>
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ frame

function FramePanel({ node, layout }: { node: FrameNode; layout: Map<string, LayoutEntry> }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  const lay = node.layout;
  const setMode = (mode: "flow" | "absolute") =>
    edit((n) => {
      const f = n as FrameNode;
      if (f.layout.mode === mode) return;
      const self = layout.get(f.id);
      const [pt, , , pl] = sidesOf(f.padding);
      const bw = f.border?.widthMm ?? 0;
      const dir = mode === "flow" ? "column" : "row";
      for (const c of f.children) {
        const e = layout.get(c.id);
        const g = e && self ? { x: e.xMm - self.xMm - pl - bw, y: e.yMm - self.yMm - pt - bw, w: e.widthMm, h: e.heightMm } : null;
        placeFor(c, mode, g, dir);
      }
      f.layout = mode === "flow" ? { mode: "flow", direction: "column", gap: 1 } : { mode: "absolute" };
    });
  const setL = (k: string, v: unknown) =>
    edit((n) => {
      const l = { ...(n as FrameNode).layout, [k]: v } as Record<string, unknown>;
      if (v === undefined) delete l[k];
      (n as FrameNode).layout = l as unknown as FrameNode["layout"];
    });
  const [pt, pr, pb, pl] = sidesOf(node.padding);
  return (
    <Section title={t("des.frame")}>
      <Row label={t("des.mode")}>
        <Sel value={lay.mode} options={[["flow", t("des.flow")], ["absolute", t("des.absolute")]]} onChange={setMode} />
      </Row>
      {lay.mode === "flow" && (
        <>
          <Row label={t("des.direction")}>
            <Sel value={lay.direction} options={[["row", t("des.row")], ["column", t("des.column")]]} onChange={(v) => setL("direction", v)} />
          </Row>
          <Row label={t("des.gap")}><Num value={lay.gap} suffix="mm" onChange={(v) => setL("gap", v)} /></Row>
          <Row label={t("des.justify")}>
            <Sel value={lay.justify ?? "start"} options={["start", "center", "end", "space-between", "space-around", "space-evenly"]} onChange={(v) => setL("justify", v)} />
          </Row>
          <Row label={t("des.align")}>
            <Sel value={lay.align ?? "stretch"} options={["start", "center", "end", "stretch"]} onChange={(v) => setL("align", v)} />
          </Row>
          <Check checked={!!lay.wrap} label={t("des.wrap")} onChange={(v) => setL("wrap", v || undefined)} />
          <Row label={t("des.dividers")}>
            <Num value={lay.dividers?.widthMm} suffix="mm" onChange={(v) => setL("dividers", v ? { ...(lay.dividers ?? {}), widthMm: v } : undefined)} />
          </Row>
        </>
      )}
      <Row label={t("des.padding")}>
        {[pt, pr, pb, pl].map((v, i) => (
          <Num
            key={i}
            ariaLabel={`${t("des.padding")} ${["top", "right", "bottom", "left"][i]}`}
            value={v}
            onChange={(x) =>
              edit((n) => {
                const s = sidesOf((n as FrameNode).padding);
                s[i] = x ?? 0;
                (n as FrameNode).padding = s.every((y) => y === s[0]) ? s[0] : s;
              })
            }
          />
        ))}
      </Row>
      <Row label={t("des.border")}>
        <Num value={node.border?.widthMm} suffix="mm" onChange={(v) => edit((n) => void (v ? ((n as FrameNode).border = { ...((n as FrameNode).border ?? {}), widthMm: v }) : delete (n as FrameNode).border))} />
      </Row>
      {node.border && (
        <Row label={t("des.radius")}>
          <Num value={node.border.radiusMm} suffix="mm" onChange={(v) => edit((n) => void ((n as FrameNode).border = { ...(n as FrameNode).border!, radiusMm: v }))} />
        </Row>
      )}
      <Row label={t("des.fill")}>
        <Sel value={node.fill ?? "none"} options={["none", "black", "white"]} onChange={(v) => edit((n) => void ((n as FrameNode).fill = v))} />
      </Row>
      <Check checked={!!node.clip} label={t("des.clip")} onChange={(v) => edit((n) => void ((n as FrameNode).clip = v || undefined))} />
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ text

function TextPanel({ node, fonts, onPickLocalFont }: { node: TextNode; fonts: FontRegistryEntry[]; onPickLocalFont: Props["onPickLocalFont"] }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  const doc = useDesigner((s) => s.doc);
  const areaRef = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  const [suggest, setSuggest] = useState<{ prefix: string; at: number } | null>(null);
  const content = typeof node.content === "string" ? node.content : node.content.map((s) => s.text).join("");
  const keys = doc.fields.map((f) => f.key);
  const unknown = referencedFields(content).filter((k) => !keys.includes(k) && !BUILTINS.some((b) => b === k || b.startsWith(`${k}.`)) && k !== "counter");
  const style = node.style ?? {};
  const font = style.font ?? { family: doc.defaults?.font?.family ?? "Inter" };
  const families = useMemo(() => [...new Set(fonts.map((f) => f.family))].sort(), [fonts]);
  const weights = useMemo(() => [...new Set(fonts.filter((f) => f.family === font.family).map((f) => f.weight))].sort((a, b) => a - b), [fonts, font.family]);
  const setStyle = (k: string, v: unknown) =>
    edit((n) => {
      const s = { ...((n as TextNode).style ?? {}), [k]: v } as Record<string, unknown>;
      if (v === undefined) delete s[k];
      (n as TextNode).style = s;
    });
  const setFont = (f: FontRef) => setStyle("font", f);
  const onType = (v: string) => {
    edit((n) => void ((n as TextNode).content = v));
    const pos = areaRef.current?.selectionStart ?? v.length;
    const m = /\{\{\s*([\w.]*)$/.exec(v.slice(0, pos));
    setSuggest(m ? { prefix: m[1]!, at: pos } : null);
  };
  const insertRef = (name: string) => {
    if (!suggest) return;
    const before = content.slice(0, suggest.at - suggest.prefix.length);
    const after = content.slice(suggest.at);
    edit((n) => void ((n as TextNode).content = `${before}${name}}}${after.replace(/^\s*\}\}/, "")}`));
    setSuggest(null);
    areaRef.current?.focus();
  };
  const fieldFromSelection = () => {
    const el = areaRef.current;
    if (!el || el.selectionStart === el.selectionEnd) return;
    const sel = content.slice(el.selectionStart, el.selectionEnd);
    let key = sel.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 30) || "feld";
    if (/^\d/.test(key)) key = `f_${key}`;
    for (let i = 2; keys.includes(key); i++) key = `${key.replace(/_\d+$/, "")}_${i}`;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    useDesigner.getState().apply((d) => {
      d.fields.push({ key, label: sel.slice(0, 40), type: "text", required: false, sample: sel });
      const n = find(d, node.id)?.node as TextNode;
      n.content = `${content.slice(0, start)}{{${key}}}${content.slice(end)}`;
    });
  };
  const options = suggest
    ? [...keys, ...BUILTINS].filter((k) => k.startsWith(suggest.prefix)).slice(0, 8)
    : [];
  return (
    <Section title={t("des.text")}>
      <div className="relative">
        <Txt
          multiline
          inputRef={areaRef}
          ariaLabel={t("des.content")}
          value={content}
          onChange={onType}
          onKeyDown={(e) => {
            if (suggest && options.length && (e.key === "Enter" || e.key === "Tab")) {
              e.preventDefault();
              insertRef(options[0]!);
            } else if (e.key === "Escape") setSuggest(null);
          }}
        />
        {suggest && options.length > 0 && (
          <ul className="absolute z-20 mt-0.5 w-full rounded border border-zinc-300 bg-white shadow dark:border-zinc-700 dark:bg-zinc-900" role="listbox">
            {options.map((o) => (
              <li key={o}>
                <button type="button" className="w-full px-2 py-1 text-left font-mono hover:bg-zinc-100 dark:hover:bg-zinc-800" onMouseDown={(e) => { e.preventDefault(); insertRef(o); }}>
                  {o}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {unknown.length > 0 && <p className="text-red-600 underline decoration-wavy">{t("des.unknownRefs", { refs: unknown.join(", ") })}</p>}
      <button type="button" className="text-blue-600 hover:underline" onClick={fieldFromSelection}>{t("des.fieldFromSelection")}</button>
      <Row label={t("des.font")}>
        <Sel value={font.family} options={families.includes(font.family) ? families : [font.family, ...families]} onChange={(v) => setFont({ family: v, weight: font.weight })} />
        <button type="button" title={t("des.localFonts")} aria-label={t("des.localFonts")} className="rounded p-1 hover:bg-zinc-200 dark:hover:bg-zinc-800" onClick={() => onPickLocalFont(setFont)}>
          <Type size={14} />
        </button>
      </Row>
      <div className="pair grid grid-cols-2 gap-1.5">
        <Row label={t("des.weight")}>
          <Sel value={String(font.weight ?? 400)} options={(weights.length ? weights : [400, 700]).map(String)} onChange={(v) => setFont({ ...font, weight: Number(v), assetId: undefined })} />
        </Row>
        <Check checked={font.style === "italic"} label={t("des.italic")} onChange={(v) => setFont({ ...font, style: v ? "italic" : undefined, assetId: undefined })} />
        <Row label={t("des.size")}><Num value={style.sizeMm} suffix="mm" onChange={(v) => setStyle("sizeMm", v)} /></Row>
        <Row label={t("des.lineHeight")}><Num value={style.lineHeight} step={0.05} onChange={(v) => setStyle("lineHeight", v)} /></Row>
        <Row label={t("des.letterSpacing")}><Num value={style.letterSpacingMm} step={0.05} suffix="mm" onChange={(v) => setStyle("letterSpacingMm", v)} /></Row>
        <Row label={t("des.transform")}><Sel value={style.transform ?? "none"} options={["none", "uppercase", "lowercase"]} onChange={(v) => setStyle("transform", v === "none" ? undefined : v)} /></Row>
      </div>
      {font.assetId && <p className="truncate text-zinc-500" title={font.assetId}>{t("des.pinnedFont")}</p>}
      <div className="pair grid grid-cols-2 gap-1.5">
        <Row label={t("des.fit")}>
          <Sel value={node.fit?.mode ?? "none"} options={[["none", t("des.fitNone")], ["shrink", t("des.fitShrink")], ["grow", t("des.fitGrow")], ["both", t("des.fitBoth")]]} onChange={(v) => edit((n) => void ((n as TextNode).fit = { ...((n as TextNode).fit ?? {}), mode: v }))} />
        </Row>
        <Row label={t("des.maxLines")}><Num value={node.maxLines} step={1} min={1} onChange={(v) => edit((n) => void ((n as TextNode).maxLines = v))} /></Row>
        {node.fit && node.fit.mode !== "none" && (
          <>
            <Row label="Min"><Num value={node.fit.minSizeMm} suffix="mm" onChange={(v) => edit((n) => void ((n as TextNode).fit = { ...(n as TextNode).fit!, minSizeMm: v }))} /></Row>
            <Row label="Max"><Num value={node.fit.maxSizeMm} suffix="mm" onChange={(v) => edit((n) => void ((n as TextNode).fit = { ...(n as TextNode).fit!, maxSizeMm: v }))} /></Row>
          </>
        )}
        <Row label={t("des.alignH")}><Sel value={node.alignH ?? "left"} options={["left", "center", "right", "justify"]} onChange={(v) => edit((n) => void ((n as TextNode).alignH = v))} /></Row>
        <Row label={t("des.alignV")}><Sel value={node.alignV ?? "top"} options={["top", "middle", "bottom"]} onChange={(v) => edit((n) => void ((n as TextNode).alignV = v))} /></Row>
        <Row label={t("des.wrapText")}><Sel value={node.wrap ?? "word"} options={["word", "char", "none"]} onChange={(v) => edit((n) => void ((n as TextNode).wrap = v))} /></Row>
        <Row label={t("des.overflow")}><Sel value={node.overflow ?? "clip"} options={["clip", "ellipsis"]} onChange={(v) => edit((n) => void ((n as TextNode).overflow = v))} /></Row>
      </div>
      <div className="flex gap-3">
        <Check checked={!!style.underline} label={t("des.underline")} onChange={(v) => setStyle("underline", v || undefined)} />
        <Check checked={!!style.strike} label={t("des.strike")} onChange={(v) => setStyle("strike", v || undefined)} />
        <Check checked={!!node.hideWhenEmpty} label={t("des.hideWhenEmpty")} onChange={(v) => edit((n) => void ((n as TextNode).hideWhenEmpty = v || undefined))} />
      </div>
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ other elements

function BarcodePanel({ node }: { node: BarcodeNode }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  const twoD = ["qr", "datamatrix", "pdf417", "aztec"].includes(node.symbology);
  return (
    <Section title={t("des.barcode")}>
      <Row label={t("des.symbology")}><Sel value={node.symbology} options={SYMS} onChange={(v) => edit((n) => void ((n as BarcodeNode).symbology = v))} /></Row>
      <Row label={t("des.value")}><Txt value={node.value} onChange={(v) => edit((n) => void ((n as BarcodeNode).value = v))} /></Row>
      {node.symbology === "qr" && (
        <Row label={t("des.ecc")}><Sel value={node.ecc ?? "M"} options={["L", "M", "Q", "H"]} onChange={(v) => edit((n) => void ((n as BarcodeNode).ecc = v))} /></Row>
      )}
      <Row label={t("des.quietZone")}><Num value={node.quietZoneModules} step={1} min={0} onChange={(v) => edit((n) => void ((n as BarcodeNode).quietZoneModules = v))} /></Row>
      <Row label={t("des.minModuleDots")}><Num value={node.minModuleDots} step={1} min={1} onChange={(v) => edit((n) => void ((n as BarcodeNode).minModuleDots = v))} /></Row>
      {!twoD && <Check checked={!!node.humanReadable} label={t("des.humanReadable")} onChange={(v) => edit((n) => void ((n as BarcodeNode).humanReadable = v || undefined))} />}
      <div className="pair grid grid-cols-2 gap-1.5">
        <Row label={t("des.alignH")}><Sel value={node.alignH ?? "center"} options={["left", "center", "right"]} onChange={(v) => edit((n) => void ((n as BarcodeNode).alignH = v))} /></Row>
        <Row label={t("des.alignV")}><Sel value={node.alignV ?? "middle"} options={["top", "middle", "bottom"]} onChange={(v) => edit((n) => void ((n as BarcodeNode).alignV = v))} /></Row>
      </div>
      <Check checked={!!node.hideWhenEmpty} label={t("des.hideWhenEmpty")} onChange={(v) => edit((n) => void ((n as BarcodeNode).hideWhenEmpty = v || undefined))} />
    </Section>
  );
}

function ImagePanel({ node }: { node: ImageNode }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  const doc = useDesigner((s) => s.doc);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const imageFields = doc.fields.filter((f) => f.type === "image").map((f) => f.key);
  const src = node.source;
  return (
    <Section title={t("des.image")}>
      <Row label={t("des.source")}>
        <Sel
          value={"assetId" in src ? "__asset" : src.binding || "__asset"}
          options={[["__asset", t("des.uploaded")], ...imageFields.map((k) => [k, `{{${k}}}`] as [string, string])]}
          onChange={(v) => edit((n) => void ((n as ImageNode).source = v === "__asset" ? ("assetId" in src ? src : { binding: "" }) : { binding: v }))}
        />
      </Row>
      <label className="block cursor-pointer text-blue-600 hover:underline">
        {busy ? "…" : t("des.uploadImage")}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            setBusy(true);
            setErr(null);
            try {
              const r = await uploadFile(f, f.name);
              edit((n) => void ((n as ImageNode).source = { assetId: r.assetId }));
            } catch (x) {
              setErr((x as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        />
      </label>
      {err && <p className="text-red-600">{err}</p>}
      <div className="pair grid grid-cols-2 gap-1.5">
        <Row label={t("des.fitImage")}><Sel value={node.fit ?? "contain"} options={["contain", "cover", "fill", "none"]} onChange={(v) => edit((n) => void ((n as ImageNode).fit = v))} /></Row>
        <Row label={t("des.dither")}><Sel value={node.dither ?? "atkinson"} options={DITHERS} onChange={(v) => edit((n) => void ((n as ImageNode).dither = v))} /></Row>
        {(node.dither ?? "atkinson") === "threshold" && (
          <Row label={t("des.threshold")}><Num value={node.threshold} step={1} min={0} max={255} onChange={(v) => edit((n) => void ((n as ImageNode).threshold = v))} /></Row>
        )}
        <Row label={t("des.brightness")}><Num value={node.brightness} step={0.05} min={-1} max={1} onChange={(v) => edit((n) => void ((n as ImageNode).brightness = v))} /></Row>
        <Row label={t("des.contrast")}><Num value={node.contrast} step={0.05} min={-1} max={1} onChange={(v) => edit((n) => void ((n as ImageNode).contrast = v))} /></Row>
      </div>
      <Check checked={!!node.invertImage} label={t("des.invertImage")} onChange={(v) => edit((n) => void ((n as ImageNode).invertImage = v || undefined))} />
    </Section>
  );
}

function ShapePanel({ node }: { node: ShapeNode }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  return (
    <Section title={t("des.shape")}>
      <Row label={t("des.shapeKind")}><Sel value={node.shape} options={[["rect", t("des.rect")], ["ellipse", t("des.ellipse")]]} onChange={(v) => edit((n) => void ((n as ShapeNode).shape = v))} /></Row>
      <Row label={t("des.fill")}><Sel value={node.fill ?? "none"} options={["none", "black", "white"]} onChange={(v) => edit((n) => void ((n as ShapeNode).fill = v))} /></Row>
      <Row label={t("des.stroke")}><Num value={node.stroke?.widthMm} suffix="mm" onChange={(v) => edit((n) => void (v ? ((n as ShapeNode).stroke = { ...((n as ShapeNode).stroke ?? {}), widthMm: v }) : delete (n as ShapeNode).stroke))} /></Row>
      {node.shape === "rect" && <Row label={t("des.radius")}><Num value={node.radiusMm} suffix="mm" onChange={(v) => edit((n) => void ((n as ShapeNode).radiusMm = v))} /></Row>}
    </Section>
  );
}

function LinePanel({ node }: { node: LineNode }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  return (
    <Section title={t("des.line")}>
      <Row label={t("des.direction")}><Sel value={node.direction} options={["horizontal", "vertical", "diagonal-down", "diagonal-up"]} onChange={(v) => edit((n) => void ((n as LineNode).direction = v))} /></Row>
      <Row label={t("des.stroke")}><Num value={node.widthMm} suffix="mm" min={0.05} onChange={(v) => edit((n) => void ((n as LineNode).widthMm = v ?? 0.3))} /></Row>
      <Row label={t("des.dash")}>
        <Num value={node.dash?.[0]} suffix="mm" onChange={(v) => edit((n) => void (v ? ((n as LineNode).dash = [v, (n as LineNode).dash?.[1] ?? v]) : delete (n as LineNode).dash))} />
        <Num value={node.dash?.[1]} suffix="mm" onChange={(v) => edit((n) => void ((n as LineNode).dash = [(n as LineNode).dash?.[0] ?? 1, v ?? 1]))} />
      </Row>
      <Row label={t("des.cap")}><Sel value={node.cap ?? "butt"} options={["butt", "round"]} onChange={(v) => edit((n) => void ((n as LineNode).cap = v))} /></Row>
    </Section>
  );
}

function TablePanel({ node }: { node: TableNode }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  const doc = useDesigner((s) => s.doc);
  const rowFields = doc.fields.filter((f) => f.type === "rows").map((f) => f.key);
  const bound = !Array.isArray(node.rows);
  return (
    <Section title={t("des.table")}>
      <Row label={t("des.columns")}>
        <Txt
          value={node.columns.map((c) => c.header ?? "").join(" | ")}
          onChange={(v) =>
            edit((n) => {
              const parts = v.split("|").map((s) => s.trim());
              const tn = n as TableNode;
              tn.columns = parts.map((h, i) => ({ ...(tn.columns[i] ?? { weight: 1 }), header: h || undefined }));
            })
          }
        />
      </Row>
      <Row label={t("des.weights")}>
        <Txt value={node.columns.map((c) => c.weight).join(" ")} onChange={(v) => edit((n) => {
          const w = v.split(/\s+/).map(Number);
          (n as TableNode).columns = (n as TableNode).columns.map((c, i) => ({ ...c, weight: w[i] && w[i]! > 0 ? w[i]! : c.weight }));
        })} />
      </Row>
      <Row label={t("des.source")}>
        <Sel value={bound ? (node.rows as { binding: string }).binding : "__static"} options={[["__static", t("des.staticRows")], ...rowFields.map((k) => [k, `{{${k}}}`] as [string, string])]} onChange={(v) => edit((n) => void ((n as TableNode).rows = v === "__static" ? [] : { binding: v }))} />
      </Row>
      {!bound && (
        <Txt multiline value={(node.rows as string[][]).map((r) => r.join("\t")).join("\n")} onChange={(v) => edit((n) => void ((n as TableNode).rows = v.split("\n").map((l) => l.split("\t"))))} ariaLabel={t("des.rows")} />
      )}
      <div className="pair grid grid-cols-2 gap-1.5">
        <Row label={t("des.borders")}><Sel value={node.borders ?? "all"} options={["none", "outer", "all", "horizontal"]} onChange={(v) => edit((n) => void ((n as TableNode).borders = v))} /></Row>
        <Row label={t("des.size")}><Num value={node.style?.sizeMm} suffix="mm" onChange={(v) => edit((n) => void ((n as TableNode).style = { ...((n as TableNode).style ?? {}), sizeMm: v }))} /></Row>
      </div>
    </Section>
  );
}

function ComponentPanel({ node, components }: { node: ComponentNode; components: ComponentInfo[] }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  const info = components.find((c) => c.id === node.componentId);
  return (
    <Section title={t("des.component")}>
      <p>
        {info?.name ?? node.componentId} · v{node.version}
      </p>
      {info && info.currentVersion > node.version && (
        <button type="button" className="flex items-center gap-1 text-blue-600 hover:underline" onClick={() => edit((n) => void ((n as ComponentNode).version = info.currentVersion))}>
          <ArrowUpCircle size={14} /> {t("des.updateComponent", { v: info.currentVersion })}
        </button>
      )}
      {(info?.fields ?? []).map((f) => (
        <Row key={f.key} label={f.label}>
          <Txt value={node.fieldMap?.[f.key] ?? ""} placeholder={`{{${f.key}}}`} onChange={(v) => edit((n) => {
            const c = n as ComponentNode;
            c.fieldMap = { ...(c.fieldMap ?? {}), [f.key]: v };
            if (!v) delete c.fieldMap[f.key];
          })} />
        </Row>
      ))}
    </Section>
  );
}

function CableFlagPanel({ node }: { node: CableFlagNode }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  return (
    <Section title={t("des.cableFlag")}>
      <Row label={t("des.diameter")}>
        <Txt value={String(node.cableDiameterMm)} onChange={(v) => edit((n) => void ((n as CableFlagNode).cableDiameterMm = /^\d+([.,]\d+)?$/.test(v) ? Number(v.replace(",", ".")) : v))} />
      </Row>
      <Row label={t("des.allowance")}><Num value={node.wrapAllowanceMm} suffix="mm" onChange={(v) => edit((n) => void ((n as CableFlagNode).wrapAllowanceMm = v))} /></Row>
      <Row label={t("des.axis")}><Sel value={node.axis ?? "horizontal"} options={["horizontal", "vertical"]} onChange={(v) => edit((n) => void ((n as CableFlagNode).axis = v))} /></Row>
      <Row label={t("des.faceB")}><Sel value={String(node.faceBRotation ?? 180)} options={["0", "180"]} onChange={(v) => edit((n) => void ((n as CableFlagNode).faceBRotation = Number(v) as 0 | 180))} /></Row>
      <Check checked={!!node.wrapGuides} label={t("des.wrapGuides")} onChange={(v) => edit((n) => void ((n as CableFlagNode).wrapGuides = v || undefined))} />
    </Section>
  );
}

function VisibilityPanel({ node }: { node: LabelNode }) {
  const { t } = useTranslation();
  const edit = useEdit(node.id);
  const doc = useDesigner((s) => s.doc);
  const cond = node.visibleWhen as
    | { field?: string; op?: string; labelWidthMm?: { min?: number; max?: number }; labelHeightMm?: { min?: number; max?: number } }
    | undefined;
  const isField = typeof cond?.field === "string" && (cond.op === "notEmpty" || cond.op === "truthy");
  const sizeAxis = cond && !cond.field ? (cond.labelHeightMm && !cond.labelWidthMm ? "h" : cond.labelWidthMm && !cond.labelHeightMm ? "w" : null) : null;
  const sizeRange = sizeAxis === "h" ? cond!.labelHeightMm! : sizeAxis === "w" ? cond!.labelWidthMm! : undefined;
  const simple = !cond || isField || sizeAxis !== null;
  const value = !cond ? "__always" : isField ? cond.field! : sizeAxis === "h" ? "__height" : "__width";
  return (
    <Section title={t("des.visibility")} open={!!node.visibleWhen}>
      {simple ? (
        <>
          <Row label={t("des.visibleIf")}>
            <Sel
              value={value}
              options={[
                ["__always", t("des.always")],
                ...doc.fields.map((f) => [f.key, t("des.fieldFilled", { field: f.label })] as [string, string]),
                ["__height", t("des.labelHeightAtLeast")],
                ["__width", t("des.labelWidthAtLeast")],
              ]}
              onChange={(v) =>
                edit((n) => {
                  if (v === "__always") delete n.visibleWhen;
                  else if (v === "__height") n.visibleWhen = { labelHeightMm: { min: sizeRange?.min ?? 20 } };
                  else if (v === "__width") n.visibleWhen = { labelWidthMm: { min: sizeRange?.min ?? 40 } };
                  else n.visibleWhen = { field: v, op: "notEmpty" };
                })
              }
            />
          </Row>
          {sizeAxis && (
            <div className="pair grid grid-cols-2 gap-1.5">
              <Row label="Min">
                <Num value={sizeRange?.min} suffix="mm" onChange={(v) => edit((n) => void (n.visibleWhen = { [sizeAxis === "h" ? "labelHeightMm" : "labelWidthMm"]: { ...sizeRange, min: v } }))} />
              </Row>
              <Row label="Max">
                <Num value={sizeRange?.max} suffix="mm" onChange={(v) => edit((n) => void (n.visibleWhen = { [sizeAxis === "h" ? "labelHeightMm" : "labelWidthMm"]: { ...sizeRange, max: v } }))} />
              </Row>
            </div>
          )}
        </>
      ) : (
        <pre className="overflow-x-auto rounded bg-zinc-100 p-1 dark:bg-zinc-800">{JSON.stringify(node.visibleWhen)}</pre>
      )}
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ document

function DocumentPanel() {
  const { t } = useTranslation();
  const doc = useDesigner((s) => s.doc);
  const apply = useDesigner((s) => s.apply);
  const size = doc.size;
  const setSize = (patch: Record<string, unknown>) =>
    apply((d) => {
      const s = { ...d.size, ...patch } as Record<string, unknown>;
      for (const k of Object.keys(s)) if (s[k] === undefined) delete s[k];
      d.size = s as unknown as LabelDocument["size"];
    });
  return (
    <div className="text-xs">
      <Section title={t("des.document")}>
        <Row label={t("des.sizeMode")}>
          <Sel
            value={size.mode}
            options={[["flexible", t("des.flexible")], ["fixed", t("des.fixed")]]}
            onChange={(v) =>
              apply((d) => {
                const w = d.size.mode === "fixed" ? d.size.widthMm : d.size.designWidthMm;
                const h = d.size.mode === "fixed" ? d.size.heightMm : d.size.designHeightMm;
                d.size = v === "fixed" ? { mode: "fixed", widthMm: w, heightMm: h } : { mode: "flexible", designWidthMm: w, designHeightMm: h };
              })
            }
          />
        </Row>
        {size.mode === "fixed" ? (
          <div className="pair grid grid-cols-2 gap-1.5">
            <Row label={t("des.width")}><Num value={size.widthMm} suffix="mm" min={1} onChange={(v) => setSize({ widthMm: v ?? 1 })} /></Row>
            <Row label={t("des.height")}><Num value={size.heightMm} suffix="mm" min={1} onChange={(v) => setSize({ heightMm: v ?? 1 })} /></Row>
          </div>
        ) : (
          <>
            <div className="pair grid grid-cols-2 gap-1.5">
              <Row label={t("des.designWidth")}><Num value={size.designWidthMm} suffix="mm" min={1} onChange={(v) => setSize({ designWidthMm: v ?? 1 })} /></Row>
              <Row label={t("des.designHeight")}><Num value={size.designHeightMm} suffix="mm" min={1} onChange={(v) => setSize({ designHeightMm: v ?? 1 })} /></Row>
              <Row label="Min W"><Num value={size.minWidthMm} suffix="mm" onChange={(v) => setSize({ minWidthMm: v })} /></Row>
              <Row label="Max W"><Num value={size.maxWidthMm} suffix="mm" onChange={(v) => setSize({ maxWidthMm: v })} /></Row>
              <Row label="Min H"><Num value={size.minHeightMm} suffix="mm" onChange={(v) => setSize({ minHeightMm: v })} /></Row>
              <Row label="Max H"><Num value={size.maxHeightMm} suffix="mm" onChange={(v) => setSize({ maxHeightMm: v })} /></Row>
            </div>
            <Check
              checked={!!size.autoLength}
              label={t("des.autoLength")}
              onChange={(v) => setSize({ autoLength: v ? { minMm: 10, maxMm: 200 } : undefined })}
            />
            {size.autoLength && (
              <div className="pair grid grid-cols-2 gap-1.5">
                <Row label="Min"><Num value={size.autoLength.minMm} suffix="mm" onChange={(v) => setSize({ autoLength: { ...size.autoLength!, minMm: v ?? 10 } })} /></Row>
                <Row label="Max"><Num value={size.autoLength.maxMm} suffix="mm" onChange={(v) => setSize({ autoLength: { ...size.autoLength!, maxMm: v ?? 200 } })} /></Row>
              </div>
            )}
          </>
        )}
        <Row label={t("des.orientation")}>
          <Sel value={doc.orientation ?? "any"} options={[["any", t("des.any")], ["landscape", t("des.landscape")], ["portrait", t("des.portrait")]]} onChange={(v) => apply((d) => void (v === "any" ? delete d.orientation : (d.orientation = v)))} />
        </Row>
      </Section>
    </div>
  );
}

function AlignTools({ layout }: { layout: Map<string, LayoutEntry> }) {
  const { t } = useTranslation();
  const selection = useDesigner((s) => s.selection);
  const doc = useDesigner((s) => s.doc);
  const locs = selection.map((id) => find(doc, id)).filter((l) => l?.parent?.layout.mode === "absolute" && l.node.box && typeof l.node.box.x === "number" && typeof l.node.box.y === "number" && !l.node.box.anchorX && !l.node.box.anchorY);
  if (locs.length < 2) return <p className="pt-2">{t("des.alignHint")}</p>;
  const align = (how: "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom" | "distH" | "distV") =>
    useDesigner.getState().apply((d) => {
      const items = selection
        .map((id) => find(d, id))
        .filter((l) => l?.node.box && typeof l.node.box.x === "number")
        .map((l) => ({ n: l!.node, e: layout.get(l!.node.id)! }))
        .filter((x) => x.e);
      const minX = Math.min(...items.map((i) => i.e.xMm));
      const maxX = Math.max(...items.map((i) => i.e.xMm + i.e.widthMm));
      const minY = Math.min(...items.map((i) => i.e.yMm));
      const maxY = Math.max(...items.map((i) => i.e.yMm + i.e.heightMm));
      const shift = (n: LabelNode, dx: number, dy: number) => {
        n.box = { ...n.box!, x: Math.round(((n.box!.x as number) + dx) * 100) / 100, y: Math.round(((n.box!.y as number) + dy) * 100) / 100 };
      };
      if (how === "distH" || how === "distV") {
        const h = how === "distH";
        const sorted = [...items].sort((a, b) => (h ? a.e.xMm - b.e.xMm : a.e.yMm - b.e.yMm));
        const total = sorted.reduce((s, i) => s + (h ? i.e.widthMm : i.e.heightMm), 0);
        const gap = ((h ? maxX - minX : maxY - minY) - total) / (sorted.length - 1);
        let pos = h ? minX : minY;
        for (const i of sorted) {
          shift(i.n, h ? pos - i.e.xMm : 0, h ? 0 : pos - i.e.yMm);
          pos += (h ? i.e.widthMm : i.e.heightMm) + gap;
        }
        return;
      }
      for (const i of items) {
        const dx = how === "left" ? minX - i.e.xMm : how === "right" ? maxX - i.e.xMm - i.e.widthMm : how === "hcenter" ? (minX + maxX) / 2 - i.e.xMm - i.e.widthMm / 2 : 0;
        const dy = how === "top" ? minY - i.e.yMm : how === "bottom" ? maxY - i.e.yMm - i.e.heightMm : how === "vcenter" ? (minY + maxY) / 2 - i.e.yMm - i.e.heightMm / 2 : 0;
        shift(i.n, dx, dy);
      }
    });
  return (
    <div className="flex flex-wrap gap-1 pt-2">
      {(["left", "hcenter", "right", "top", "vcenter", "bottom", "distH", "distV"] as const).map((h) => (
        <button key={h} type="button" className="rounded border border-zinc-300 px-1.5 py-0.5 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800" onClick={() => align(h)}>
          {t(`des.al.${h}`)}
        </button>
      ))}
    </div>
  );
}
