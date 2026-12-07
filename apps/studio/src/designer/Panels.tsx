// Left side of the designer (spec 10.4 "Links"): layers, fields, components (Bausteine), assets.
import { useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Eye, EyeOff, Lock, Plus, Trash2, Unlock } from "lucide-react";
import type { CableFlagNode, FieldDef, FieldType, FrameNode, LabelDocument, LabelNode } from "@tagwerk/label-format";
import type { FontRegistryEntry, LayoutEntry } from "@tagwerk/render";
import { get, post } from "../lib/api.ts";
import { Button, Modal } from "../components/ui.tsx";
import { Check, Num, Row, Sel, Txt } from "./controls.tsx";
import { childrenOf, find, freshId, placeFor, referencedFields } from "./doc.ts";
import { sidesOf } from "./Canvas.tsx";
import { useDesigner } from "./store.ts";
import { uploadFile } from "./fonts.ts";
import type { ComponentInfo } from "./Inspector.tsx";

// ------------------------------------------------------------------------------------------------ layers

export function LayersPanel({ layout, hidden, setHidden }: { layout: Map<string, LayoutEntry>; hidden: Set<string>; setHidden(s: Set<string>): void }) {
  const doc = useDesigner((s) => s.doc);
  const pageIdx = useDesigner((s) => s.pageIdx);
  const root = doc.pages[pageIdx]!.root;
  const [drop, setDrop] = useState<{ id: string; where: "before" | "after" | "inside" } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  function moveTo(dragId: string, targetId: string, where: "before" | "after" | "inside") {
    if (dragId === targetId) return;
    useDesigner.getState().apply((d) => {
      const src = find(d, dragId);
      const tgt = find(d, targetId);
      if (!src?.parent || !tgt) return;
      // never into itself
      let up = tgt;
      while (up?.parent) {
        if (up.parent.id === dragId || up.node.id === dragId) return;
        up = find(d, up.parent.id)!;
      }
      const dest = where === "inside" ? (tgt.node as FrameNode) : tgt.parent;
      if (!dest || dest.type !== "frame") return;
      const g = layout.get(dragId);
      const de = layout.get(dest.id);
      src.parent.children.splice(src.index, 1);
      if (src.parent.id !== dest.id) {
        const [pt, , , pl] = sidesOf(dest.padding);
        const bw = dest.border?.widthMm ?? 0;
        const geom = g && de ? { x: g.xMm - de.xMm - pl - bw, y: g.yMm - de.yMm - pt - bw, w: g.widthMm, h: g.heightMm } : null;
        placeFor(src.node, dest.layout.mode, geom, dest.layout.mode === "flow" ? dest.layout.direction : "column");
      }
      const idx = where === "inside" ? dest.children.length : dest.children.findIndex((c) => c.id === targetId) + (where === "after" ? 1 : 0);
      dest.children.splice(idx, 0, src.node);
    });
  }

  const rows: { n: LabelNode; depth: number }[] = [];
  const visit = (n: LabelNode, depth: number) => {
    rows.push({ n, depth });
    if (collapsed.has(n.id)) return;
    for (const c of childrenOf(n) ?? []) visit(c, depth + 1);
  };
  visit(root, 0);

  return (
    <ul className="py-1 text-xs" role="tree" aria-label="Ebenen">
      {rows.map(({ n, depth }) => (
        <LayerRow
          key={n.id}
          n={n}
          depth={depth}
          isRoot={n.id === root.id}
          hidden={hidden.has(n.id)}
          collapsed={collapsed.has(n.id)}
          drop={drop?.id === n.id ? drop.where : null}
          onToggleCollapse={() => {
            const s = new Set(collapsed);
            if (s.has(n.id)) s.delete(n.id);
            else s.add(n.id);
            setCollapsed(s);
          }}
          onToggleHidden={() => {
            const s = new Set(hidden);
            if (s.has(n.id)) s.delete(n.id);
            else s.add(n.id);
            setHidden(s);
          }}
          onDragOverRow={(where) => setDrop(where ? { id: n.id, where } : null)}
          onDropRow={(dragId) => {
            if (drop) moveTo(dragId, n.id, drop.where);
            setDrop(null);
          }}
        />
      ))}
    </ul>
  );
}

function LayerRow({
  n,
  depth,
  isRoot,
  hidden,
  collapsed,
  drop,
  onToggleCollapse,
  onToggleHidden,
  onDragOverRow,
  onDropRow,
}: {
  n: LabelNode;
  depth: number;
  isRoot: boolean;
  hidden: boolean;
  collapsed: boolean;
  drop: "before" | "after" | "inside" | null;
  onToggleCollapse(): void;
  onToggleHidden(): void;
  onDragOverRow(where: "before" | "after" | "inside" | null): void;
  onDropRow(dragId: string): void;
}) {
  const { t } = useTranslation();
  const selected = useDesigner((s) => s.selection.includes(n.id));
  const [renaming, setRenaming] = useState(false);
  const kids = childrenOf(n);
  const label = n.name ?? (n.type === "text" && typeof n.content === "string" ? n.content.slice(0, 24) : n.id);
  const onDragOver = (e: DragEvent) => {
    if (isRoot && !kids) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const f = (e.clientY - r.top) / r.height;
    onDragOverRow(n.type === "frame" && (f > 0.25 && f < 0.75 || isRoot) ? "inside" : f < 0.5 ? "before" : "after");
  };
  return (
    <li
      role="treeitem"
      aria-selected={selected}
      draggable={!isRoot}
      onDragStart={(e) => e.dataTransfer.setData("text/x-tagwerk-node", n.id)}
      onDragOver={onDragOver}
      onDragLeave={() => onDragOverRow(null)}
      onDrop={(e) => {
        e.preventDefault();
        const id = e.dataTransfer.getData("text/x-tagwerk-node");
        if (id) onDropRow(id);
      }}
      onClick={(e) => {
        const st = useDesigner.getState();
        st.select(e.shiftKey ? (selected ? st.selection.filter((x) => x !== n.id) : [...st.selection, n.id]) : [n.id]);
      }}
      className={`group flex cursor-default items-center gap-1 py-0.5 pr-1 ${selected ? "bg-blue-100 dark:bg-blue-950" : "hover:bg-zinc-100 dark:hover:bg-zinc-800"} ${drop === "before" ? "border-t-2 border-blue-500" : drop === "after" ? "border-b-2 border-blue-500" : drop === "inside" ? "outline outline-2 outline-blue-500" : ""}`}
      style={{ paddingLeft: 4 + depth * 12 }}
    >
      {kids?.length ? (
        <button type="button" aria-label={collapsed ? "expand" : "collapse"} onClick={(e) => { e.stopPropagation(); onToggleCollapse(); }}>
          {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        </button>
      ) : (
        <span className="w-3" />
      )}
      <span className="w-12 shrink-0 text-[10px] uppercase text-zinc-400">{t(`des.type.${n.type}`)}</span>
      {renaming ? (
        <input
          autoFocus
          className="min-w-0 flex-1 rounded border px-1"
          defaultValue={n.name ?? ""}
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => {
            const v = e.target.value.trim();
            useDesigner.getState().apply((d) => {
              const x = find(d, n.id)?.node;
              if (x) v ? (x.name = v) : delete x.name;
            });
            setRenaming(false);
          }}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      ) : (
        <span className={`min-w-0 flex-1 truncate ${hidden ? "opacity-40" : ""}`} onDoubleClick={() => setRenaming(true)}>
          {label}
        </span>
      )}
      {!isRoot && (
        <>
          <button type="button" title={t("des.hideInEditor")} aria-label={t("des.hideInEditor")} className="opacity-0 group-hover:opacity-100" onClick={(e) => { e.stopPropagation(); onToggleHidden(); }}>
            {hidden ? <EyeOff size={12} /> : <Eye size={12} />}
          </button>
          <button
            type="button"
            title={t("des.locked")}
            aria-label={t("des.locked")}
            className={n.locked ? "" : "opacity-0 group-hover:opacity-100"}
            onClick={(e) => {
              e.stopPropagation();
              useDesigner.getState().apply((d) => {
                const x = find(d, n.id)?.node;
                if (x) x.locked ? delete x.locked : (x.locked = true);
              });
            }}
          >
            {n.locked ? <Lock size={12} /> : <Unlock size={12} />}
          </button>
        </>
      )}
    </li>
  );
}

// ------------------------------------------------------------------------------------------------ fields

const FIELD_TYPES: FieldType[] = ["text", "multiline", "number", "integer", "boolean", "date", "datetime", "enum", "image", "url", "rows", "list"];
const ITEM_TYPES: FieldType[] = ["text", "multiline", "number", "integer", "boolean", "date", "url"];

/** D-171: the fields of one entry of a list field; renaming rewrites {{item.old}} in the pages. */
function ItemFieldsEditor({ field }: { field: FieldDef }) {
  const { t } = useTranslation();
  const apply = useDesigner((s) => s.apply);
  const items = field.itemFields ?? [];
  const edit = (fn: (list: FieldDef[], d: LabelDocument) => void) =>
    apply((d) => {
      const f = d.fields.find((x) => x.key === field.key);
      if (!f) return;
      f.itemFields ??= [];
      fn(f.itemFields, d);
    });
  const rename = (from: string, to: string) => {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(to) || items.some((i) => i.key === to)) return;
    edit((list, d) => {
      list.find((i) => i.key === from)!.key = to;
      const re = new RegExp(`(\\{\\{\\s*item\\.)${from}(?![\\w])`, "g");
      d.pages = JSON.parse(JSON.stringify(d.pages).replace(re, `$1${to}`)) as LabelDocument["pages"];
    });
  };
  return (
    <div className="space-y-1 rounded bg-violet-50 p-1.5 dark:bg-violet-950/40" data-testid="item-fields-editor">
      <div className="font-medium text-violet-900 dark:text-violet-200">{t("des.itemFields")}</div>
      {items.map((it, i) => (
        <div key={it.key} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1">
          <input
            className="min-w-0 rounded border border-zinc-300 px-1 py-0.5 font-mono dark:border-zinc-700 dark:bg-zinc-900"
            defaultValue={it.key}
            aria-label={`${t("des.key")} ${i + 1}`}
            onBlur={(e) => rename(it.key, e.target.value.trim())}
          />
          <Sel ariaLabel={`${t("des.fieldType")} ${i + 1}`} value={it.type} options={ITEM_TYPES} onChange={(v) => edit((list) => void (list[i]!.type = v))} />
          <button type="button" className="text-red-600" aria-label={t("des.deleteField")} onClick={() => edit((list) => void list.splice(i, 1))}>
            <Trash2 size={12} />
          </button>
          <div className="col-span-3 grid grid-cols-[1fr_auto] items-center gap-1 pl-1">
            <Txt value={it.label} placeholder={t("des.label")} onChange={(v) => edit((list) => void (list[i]!.label = v || list[i]!.key))} />
            <Check checked={it.required} label="*" onChange={(v) => edit((list) => void (list[i]!.required = v))} />
          </div>
        </div>
      ))}
      <button
        type="button"
        className="flex items-center gap-1 text-violet-800 hover:underline dark:text-violet-300"
        onClick={() =>
          edit((list) => {
            let key = "wert";
            for (let n = 2; list.some((x) => x.key === key); n++) key = `wert${n}`;
            list.push({ key, label: key, type: "text", required: false });
          })
        }
      >
        <Plus size={12} /> {t("des.addItemField")}
      </button>
    </div>
  );
}

export function FieldsPanel() {
  const { t } = useTranslation();
  const doc = useDesigner((s) => s.doc);
  const apply = useDesigner((s) => s.apply);
  const [open, setOpen] = useState<string | null>(null);
  const pagesJson = JSON.stringify(doc.pages);
  // a list field is "used" by the repeat frame that names it (D-171)
  const used = new Set([...referencedFields(pagesJson), ...[...pagesJson.matchAll(/"repeat":\{"field":"([^"]+)"/g)].map((m) => m[1]!)]);
  const setField = (key: string, patch: Partial<FieldDef>) =>
    apply((d) => {
      const f = d.fields.find((x) => x.key === key);
      if (!f) return;
      Object.assign(f, patch);
      for (const k of Object.keys(patch) as (keyof FieldDef)[]) if (patch[k] === undefined) delete f[k];
    });
  const rename = (from: string, to: string) => {
    if (!/^[A-Za-z_][\w]*$/.test(to) || doc.fields.some((f) => f.key === to)) return;
    apply((d) => {
      d.fields.find((f) => f.key === from)!.key = to;
      // rewrite references {{from…}} in the pages
      const re = new RegExp(`(\\{\\{\\s*)${from}(?![\\w])`, "g");
      d.pages = JSON.parse(JSON.stringify(d.pages).replace(re, `$1${to}`)) as LabelDocument["pages"];
    });
    setOpen(to);
  };
  return (
    <div className="space-y-1 p-2 text-xs">
      <div className="mb-2 rounded-md bg-blue-50 p-2 text-blue-900 dark:bg-blue-950/40 dark:text-blue-200" data-testid="fields-intro">
        <p className="font-medium">{t("des.fieldsIntroTitle")}</p>
        <p className="mt-0.5 text-[11px]">{t("des.fieldsIntro")}</p>
        <ol className="mt-1 list-decimal pl-4 text-[11px]">
          <li>{t("des.fieldsStep1")}</li>
          <li>{t("des.fieldsStep2")}</li>
          <li>{t("des.fieldsStep3")}</li>
        </ol>
      </div>
      {doc.fields.map((f) => (
        <div key={f.key} className="rounded border border-zinc-200 dark:border-zinc-800">
          <button type="button" className="flex w-full items-center gap-1 px-2 py-1 text-left" onClick={() => setOpen(open === f.key ? null : f.key)}>
            <span className="truncate font-medium">{f.label || f.key}</span>
            <span className="truncate font-mono text-zinc-400">{`{{${f.key}}}`}</span>
            {f.required && <span className="text-red-600">*</span>}
            <span className="ml-auto text-zinc-400">{f.type}</span>
            {!used.has(f.key) && <span className="text-amber-600" title={t("des.unusedField")}>•</span>}
          </button>
          {open === f.key && (
            <div className="space-y-1.5 border-t border-zinc-200 p-2 dark:border-zinc-800">
              <Row label={t("des.key")}>
                <input className="w-full rounded border border-zinc-300 px-1.5 py-1 font-mono dark:border-zinc-700 dark:bg-zinc-900" defaultValue={f.key} aria-label={t("des.key")} onBlur={(e) => rename(f.key, e.target.value.trim())} />
              </Row>
              <Row label={t("des.label")}><Txt value={f.label} onChange={(v) => setField(f.key, { label: v })} /></Row>
              <Row label={t("des.fieldType")}><Sel value={f.type} options={FIELD_TYPES} onChange={(v) =>
                    setField(f.key, {
                      type: v,
                      options: v === "enum" ? (f.options ?? [{ value: "a", label: "A" }]) : undefined,
                      itemFields: v === "list" ? (f.itemFields ?? [{ key: "name", label: "Name", type: "text", required: false }]) : undefined,
                      ...(v === "list" ? { sample: undefined, default: undefined } : {}),
                    })
                  } /></Row>
              <Check checked={f.required} label={t("des.required")} onChange={(v) => setField(f.key, { required: v })} />
              {f.type === "list" && (
                <>
                  <ItemFieldsEditor field={f} />
                  <div className="pair grid grid-cols-2 gap-1.5">
                    <Row label="Min"><Num value={f.min} step={1} min={0} onChange={(v) => setField(f.key, { min: v })} /></Row>
                    <Row label="Max"><Num value={f.max} step={1} min={1} onChange={(v) => setField(f.key, { max: v })} /></Row>
                  </div>
                </>
              )}
              {f.type !== "image" && f.type !== "rows" && f.type !== "boolean" && f.type !== "list" && (
                <Row label={t("des.sample")}><Txt value={String(f.sample ?? "")} onChange={(v) => setField(f.key, { sample: v === "" ? undefined : f.type === "number" || f.type === "integer" ? Number(v) : v })} /></Row>
              )}
              {f.type === "boolean" && <Check checked={f.sample === true} label={t("des.sample")} onChange={(v) => setField(f.key, { sample: v })} />}
              {f.type !== "list" && <Row label={t("des.default")}><Txt value={f.default === undefined ? "" : String(f.default)} onChange={(v) => setField(f.key, { default: v === "" ? undefined : v })} /></Row>}
              {f.type === "enum" && (
                <Row label={t("des.options")}>
                  <Txt value={(f.options ?? []).map((o) => (o.label !== o.value ? `${o.value}=${o.label}` : o.value)).join(", ")} onChange={(v) => setField(f.key, { options: v.split(",").map((s) => s.trim()).filter(Boolean).map((s) => { const [val, lab] = s.split("="); return { value: val!.trim(), label: (lab ?? val!).trim() }; }) })} />
                </Row>
              )}
              {(f.type === "text" || f.type === "multiline") && (
                <>
                  <Row label={t("des.pattern")}><Txt value={f.pattern ?? ""} onChange={(v) => setField(f.key, { pattern: v || undefined })} /></Row>
                  <div className="pair grid grid-cols-2 gap-1.5">
                    <Row label="Min"><Num value={f.minLength} step={1} onChange={(v) => setField(f.key, { minLength: v })} /></Row>
                    <Row label="Max"><Num value={f.maxLength} step={1} onChange={(v) => setField(f.key, { maxLength: v })} /></Row>
                  </div>
                </>
              )}
              {(f.type === "number" || f.type === "integer") && (
                <div className="pair grid grid-cols-2 gap-1.5">
                  <Row label="Min"><Num value={f.min} onChange={(v) => setField(f.key, { min: v })} /></Row>
                  <Row label="Max"><Num value={f.max} onChange={(v) => setField(f.key, { max: v })} /></Row>
                </div>
              )}
              <Row label={t("des.help")}><Txt value={f.help ?? ""} onChange={(v) => setField(f.key, { help: v || undefined })} /></Row>
              <button type="button" className="flex items-center gap-1 text-red-600 hover:underline" onClick={() => apply((d) => void (d.fields = d.fields.filter((x) => x.key !== f.key)))}>
                <Trash2 size={12} /> {t("des.deleteField")}
              </button>
            </div>
          )}
        </div>
      ))}
      <Button
        className="w-full"
        onClick={() => {
          let key = "feld";
          for (let i = 2; doc.fields.some((f) => f.key === key); i++) key = `feld${i}`;
          apply((d) => void d.fields.push({ key, label: key, type: "text", required: false, sample: "Beispiel" }));
          setOpen(key);
        }}
      >
        <Plus size={14} /> {t("des.addField")}
      </Button>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ components

export function ComponentsPanel({ components, layout }: { components: ComponentInfo[]; layout: Map<string, LayoutEntry> }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const selection = useDesigner((s) => s.selection);
  const doc = useDesigner((s) => s.doc);
  const [saveOpen, setSaveOpen] = useState(false);
  const insert = (c: ComponentInfo) => {
    const st = useDesigner.getState();
    const sel = st.selection[0] ? find(st.doc, st.selection[0]) : null;
    const targetId = sel?.node.type === "frame" ? sel.node.id : (sel?.parent?.id ?? st.doc.pages[st.pageIdx]!.root.id);
    let id = "";
    st.apply((d) => {
      const f = find(d, targetId)!.node as FrameNode;
      const fieldMap: Record<string, string> = {};
      for (const cf of c.fields) if (d.fields.some((x) => x.key === cf.key)) fieldMap[cf.key] = `{{${cf.key}}}`;
      const n: LabelNode = { id: freshId(d, "component"), type: "component", componentId: c.id, version: c.currentVersion, ...(Object.keys(fieldMap).length ? { fieldMap } : {}) };
      placeFor(n, f.layout.mode, f.layout.mode === "absolute" ? { x: 2, y: 2, w: 20, h: 10 } : null);
      f.children.push(n);
      id = n.id;
    });
    st.select([id]);
  };
  const selNode = selection.length === 1 ? find(doc, selection[0]!)?.node : null;
  return (
    <div className="space-y-1 p-2 text-xs">
      {components.length === 0 && <p className="text-zinc-500">{t("des.noComponents")}</p>}
      {components.map((c) => (
        <button key={c.id} type="button" className="flex w-full items-center justify-between rounded border border-zinc-200 px-2 py-1.5 text-left hover:bg-zinc-100 dark:border-zinc-800 dark:hover:bg-zinc-800" onClick={() => insert(c)}>
          <span>{c.name}</span>
          <span className="text-zinc-400">v{c.currentVersion}</span>
        </button>
      ))}
      <Button className="w-full" disabled={!selNode || selNode.id === doc.pages[0]?.root.id} onClick={() => setSaveOpen(true)}>
        {t("des.saveAsComponent")}
      </Button>
      {saveOpen && selNode && (
        <SaveComponentDialog
          node={selNode}
          entry={layout.get(selNode.id)}
          onClose={() => setSaveOpen(false)}
          onSaved={() => {
            void qc.invalidateQueries({ queryKey: ["components"] });
            setSaveOpen(false);
          }}
        />
      )}
    </div>
  );
}

function SaveComponentDialog({ node, entry, onClose, onSaved }: { node: LabelNode; entry?: LayoutEntry; onClose(): void; onSaved(): void }) {
  const { t } = useTranslation();
  const doc = useDesigner((s) => s.doc);
  const [name, setName] = useState(node.name ?? "Baustein");
  const [err, setErr] = useState<string | null>(null);
  async function save() {
    const sub = structuredClone(node);
    delete sub.box;
    delete sub.flex;
    const root: FrameNode =
      sub.type === "frame" ? { ...sub, id: "root" } : { id: "root", type: "frame", layout: { mode: "flow", direction: "column" }, children: [{ ...sub, flex: { grow: 1 } }] };
    const keys = new Set(referencedFields(JSON.stringify(root)));
    const component: LabelDocument = {
      format: "tagwerk.label/1",
      size: { mode: "flexible", designWidthMm: Math.round((entry?.widthMm ?? 30) * 10) / 10, designHeightMm: Math.round((entry?.heightMm ?? 15) * 10) / 10 },
      fields: doc.fields.filter((f) => keys.has(f.key)),
      pages: [{ id: "p1", root }],
    };
    try {
      await post("/templates", { name, kind: "component", document: component });
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  return (
    <Modal open title={t("des.saveAsComponent")} onOpenChange={(v) => !v && onClose()}>
      <div className="space-y-3">
        <input className="w-full rounded border border-zinc-300 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={name} onChange={(e) => setName(e.target.value)} aria-label={t("des.name")} />
        <p className="text-xs text-zinc-500">{t("des.componentHint")}</p>
        {err && <p className="text-sm text-red-600">{err}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={save} disabled={!name.trim()}>{t("common.save")}</Button>
        </div>
      </div>
    </Modal>
  );
}

export function useComponents() {
  return useQuery({
    queryKey: ["components"],
    queryFn: async () => {
      const r = await get<{ items: { id: string; name: string; currentVersion: number; document: LabelDocument }[] }>("/templates?kind=component&withDocument=true");
      return r.items.map((c) => ({ id: c.id, name: c.name, currentVersion: c.currentVersion, fields: c.document?.fields ?? [] }));
    },
  });
}

// ------------------------------------------------------------------------------------------------ assets

export function AssetsPanel({ fonts, onFontsChanged, onPickLocalFont }: { fonts: FontRegistryEntry[]; onFontsChanged(): void; onPickLocalFont(): void }) {
  const { t } = useTranslation();
  const doc = useDesigner((s) => s.doc);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const images = [...new Set((JSON.stringify(doc.pages).match(/"assetId":"(sha256:[0-9a-f]{64})"/g) ?? []).map((m) => m.slice(11, -1)))].filter((id) => !fonts.some((f) => f.assetId === id));
  const families = [...new Map(fonts.map((f) => [f.family, f])).values()];
  return (
    <div className="space-y-3 p-2 text-xs">
      <div>
        <h3 className="mb-1 font-semibold">{t("des.images")}</h3>
        <div className="grid grid-cols-3 gap-1">
          {images.map((id) => (
            <img key={id} src={`/api/v1/assets/${id}`} alt="" className="aspect-square w-full rounded border border-zinc-200 object-contain dark:border-zinc-800" />
          ))}
        </div>
        {images.length === 0 && <p className="text-zinc-500">{t("des.noImages")}</p>}
      </div>
      <div>
        <h3 className="mb-1 font-semibold">{t("des.fonts")}</h3>
        <ul className="max-h-60 space-y-0.5 overflow-y-auto">
          {families.map((f) => (
            <li key={f.family} className="flex justify-between">
              <span>{f.family}</span>
              <span className="text-zinc-400">{f.source === "bundled" ? t("des.bundled") : t("des.uploadedFont")}</span>
            </li>
          ))}
        </ul>
        <label className="mt-2 block cursor-pointer text-blue-600 hover:underline">
          {busy ? "…" : t("des.uploadFont")}
          <input
            type="file"
            accept=".ttf,.otf,.ttc,font/ttf,font/otf"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              setBusy(true);
              setErr(null);
              try {
                await uploadFile(file, file.name);
                onFontsChanged();
              } catch (x) {
                setErr((x as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
        <button type="button" className="mt-1 block text-blue-600 hover:underline" onClick={onPickLocalFont}>{t("des.localFonts")}</button>
        {err && <p className="text-red-600">{err}</p>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ cable flag wizard

/** Spec 10.4 / 3.3.7: cable diameter + wrap axis with a schematic drawing; inserts a cable flag that fills the label. */
export function CableFlagWizard({ open, onClose }: { open: boolean; onClose(): void }) {
  const { t } = useTranslation();
  const doc = useDesigner((s) => s.doc);
  const [d, setD] = useState<number | undefined>(6);
  const [allowance, setAllowance] = useState<number | undefined>(1);
  const [axis, setAxis] = useState<"horizontal" | "vertical">("horizontal");
  const [guides, setGuides] = useState(true);
  const [lines, setLines] = useState(1);
  const [rotate, setRotate] = useState(false);
  const [upsideDown, setUpsideDown] = useState(true);
  const w = doc.size.mode === "fixed" ? doc.size.widthMm : doc.size.designWidthMm;
  const h = doc.size.mode === "fixed" ? doc.size.heightMm : doc.size.designHeightMm;
  const L = axis === "horizontal" ? w : h;
  const wrap = Math.PI * (d ?? 0) + (allowance ?? 1);
  const face = (L - wrap) / 2;
  const tooShort = face < 6;
  const sx = 260 / Math.max(w, h);
  const insert = () => {
    useDesigner.getState().apply((doc2) => {
      const root = doc2.pages[useDesigner.getState().pageIdx]!.root;
      // one field per line (user feedback: several lines, filled in when printing)
      const keys: string[] = [];
      if (lines === 1) {
        const k = doc2.fields[0]?.key;
        if (k) keys.push(k);
        else {
          doc2.fields.push({ key: "text", label: "Text", type: "multiline", required: false, sample: "NAS" });
          keys.push("text");
        }
      } else {
        for (let i = 1; i <= lines; i++) {
          let k = `zeile_${i}`;
          for (let j = 2; doc2.fields.some((f) => f.key === k); j++) k = `zeile_${i}_${j}`;
          doc2.fields.push({ key: k, label: t("des.lineN", { n: i }), type: "text", required: false, sample: i === 1 ? "NAS" : `Port ${i}` });
          keys.push(k);
        }
      }
      const texts: LabelNode[] = keys.map((k, i) => ({
        id: freshId(doc2, "text"),
        type: "text",
        content: `{{${k}}}`,
        style: { sizeMm: 4, ...(i === 0 && lines > 1 ? { font: { family: "Inter", weight: 700 } } : {}) },
        alignH: "center",
        alignV: "middle",
        fit: { mode: "both", minSizeMm: 1.2, maxSizeMm: 8 },
        flex: { grow: 1, shrink: 1, basis: 0 },
      }) as LabelNode);
      // turned text: the lines sit in a frame that is rotated as a whole, so their order stays readable
      const content: LabelNode = rotate
        ? { id: freshId(doc2, "frame"), type: "frame", rotation: 90, layout: { mode: "flow", direction: "column", gap: 0.3, align: "stretch" }, flex: { grow: 1, shrink: 1, basis: 0 }, children: texts }
        : texts.length === 1
          ? texts[0]!
          : { id: freshId(doc2, "frame"), type: "frame", layout: { mode: "flow", direction: "column", gap: 0.3, align: "stretch" }, flex: { grow: 1, shrink: 1, basis: 0 }, children: texts };
      const flag: CableFlagNode = {
        id: freshId(doc2, "cableFlag"),
        type: "cableFlag",
        cableDiameterMm: d ?? 6,
        wrapAllowanceMm: allowance,
        axis,
        faceBRotation: upsideDown ? 180 : 0,
        wrapGuides: guides || undefined,
        flex: { grow: 1 },
        face: {
          id: freshId(doc2, "frame"),
          type: "frame",
          padding: 1,
          layout: { mode: "flow", direction: "column", justify: "center", align: "stretch" },
          children: [content],
        },
      };
      placeFor(flag, root.layout.mode, root.layout.mode === "absolute" ? { x: 0, y: 0, w, h } : null);
      root.children.push(flag);
    });
    onClose();
  };
  return (
    <Modal open={open} title={t("des.cableWizard")} onOpenChange={(v) => !v && onClose()}>
      <div className="space-y-3 text-sm">
        <div className="grid grid-cols-2 gap-2">
          <Row label={t("des.diameter")}><Num value={d} suffix="mm" min={0.5} onChange={setD} /></Row>
          <Row label={t("des.allowance")}><Num value={allowance} suffix="mm" onChange={setAllowance} /></Row>
          <Row label={t("des.axis")}><Sel value={axis} options={[["horizontal", t("des.alongWidth")], ["vertical", t("des.alongHeight")]]} onChange={(v) => setAxis(v as "horizontal" | "vertical")} /></Row>
          <Check checked={guides} label={t("des.wrapGuides")} onChange={setGuides} />
          <Row label={t("des.flagLines")}><Sel value={String(lines)} options={["1", "2", "3", "4"]} onChange={(v) => setLines(Number(v))} /></Row>
          <Check checked={rotate} label={t("des.flagRotate")} onChange={setRotate} />
          <Check checked={upsideDown} label={t("des.flagUpsideDown")} onChange={setUpsideDown} />
        </div>
        <svg width={w * sx + 2} height={h * sx + 2} className="mx-auto block" role="img" aria-label={t("des.cableWizard")}>
          <rect x={1} y={1} width={w * sx} height={h * sx} fill="white" stroke="#444" />
          {axis === "horizontal" ? (
            <>
              <rect x={1 + Math.max(0, face) * sx} y={1} width={Math.min(wrap, w) * sx} height={h * sx} fill="#e5e7eb" />
              <text x={1 + (Math.max(0, face) / 2) * sx} y={h * sx / 2} textAnchor="middle" fontSize={12} transform={rotate ? `rotate(90 ${1 + (Math.max(0, face) / 2) * sx} ${h * sx / 2 - 4})` : undefined}>A</text>
              <text x={1 + (L - Math.max(0, face) / 2) * sx} y={h * sx / 2} textAnchor="middle" fontSize={12} transform={`rotate(${(upsideDown ? 180 : 0) + (rotate ? 90 : 0)} ${1 + (L - Math.max(0, face) / 2) * sx} ${h * sx / 2 - 4})`}>A</text>
            </>
          ) : (
            <>
              <rect x={1} y={1 + Math.max(0, face) * sx} width={w * sx} height={Math.min(wrap, h) * sx} fill="#e5e7eb" />
              <text x={w * sx / 2} y={1 + (Math.max(0, face) / 2) * sx + 4} textAnchor="middle" fontSize={12}>A</text>
              <text x={w * sx / 2} y={1 + (L - Math.max(0, face) / 2) * sx} textAnchor="middle" fontSize={12} transform={`rotate(180 ${w * sx / 2} ${1 + (L - Math.max(0, face) / 2) * sx - 4})`}>A</text>
            </>
          )}
        </svg>
        <p className="text-xs text-zinc-500">{t("des.cableInfo", { wrap: wrap.toFixed(1), face: face.toFixed(1) })}</p>
        {tooShort && <p className="text-xs text-red-600">{t("des.cableTooShort")}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={insert} disabled={tooShort || !d}>{t("des.insert")}</Button>
        </div>
      </div>
    </Modal>
  );
}
