// Validation (spec 3.11): schema + structure + bindings. Data validation per field (spec 3.6).
import { checkTemplate } from "./bindings.ts";
import { LabelDocumentSchema } from "./schema.ts";
import { designSize } from "./size.ts";
import type { Condition, Diagnostic, FieldDef, FrameNode, LabelDocument, LabelNode } from "./types.ts";

export const LIMITS = { maxNodes: 500, maxDepth: 16, maxBytes: 2 * 1024 * 1024, maxRecords: 1000 } as const;

function nodeIdAtPath(doc: unknown, path: PropertyKey[]): { nodeId?: string; pageId?: string } {
  let cur: unknown = doc;
  let nodeId: string | undefined;
  let pageId: string | undefined;
  for (let i = 0; i < path.length; i++) {
    if (cur === null || typeof cur !== "object") break;
    cur = (cur as Record<PropertyKey, unknown>)[path[i]!];
    if (cur && typeof cur === "object" && typeof (cur as { id?: unknown }).id === "string") {
      if (path[i - 1] === "pages") pageId = (cur as { id: string }).id;
      else nodeId = (cur as { id: string }).id;
    }
  }
  return { nodeId, pageId };
}

/** Schema-validates and returns either the typed document or diagnostics. */
export function parseDocument(input: unknown): { ok: true; doc: LabelDocument } | { ok: false; diagnostics: Diagnostic[] } {
  const r = LabelDocumentSchema.safeParse(input);
  if (r.success) return { ok: true, doc: r.data };
  return {
    ok: false,
    diagnostics: r.error.issues.map((iss) => ({
      severity: "error" as const,
      code: (iss as { params?: { code?: string } }).params?.code ?? "schema",
      message: `${iss.path.join(".") || "(Wurzel)"}: ${iss.message}`,
      ...nodeIdAtPath(input, iss.path),
      details: { path: iss.path.join("."), issue: iss.code },
    })),
  };
}

export function walkNodes(root: LabelNode, fn: (n: LabelNode, depth: number, parent: FrameNode | null) => void, depth = 1, parent: FrameNode | null = null) {
  fn(root, depth, parent);
  if (root.type === "frame") for (const c of root.children) walkNodes(c, fn, depth + 1, root);
  if (root.type === "cableFlag") walkNodes(root.face, fn, depth + 1, null);
}

function conditionFields(c: Condition, out: string[]) {
  if ("all" in c) c.all.forEach((x) => conditionFields(x, out));
  else if ("any" in c) c.any.forEach((x) => conditionFields(x, out));
  else if ("not" in c) conditionFields(c.not, out);
  else if ("field" in c) out.push(c.field);
}

export function validateDocument(input: unknown): Diagnostic[] {
  const parsed = parseDocument(input);
  if (!parsed.ok) return parsed.diagnostics;
  const doc = parsed.doc;
  const diags: Diagnostic[] = [];
  const err = (code: string, message: string, extra: Partial<Diagnostic> = {}) => diags.push({ severity: "error", code, message, ...extra });

  const { assets, ...withoutAssets } = doc;
  void assets;
  const bytes = new TextEncoder().encode(JSON.stringify(withoutAssets)).length;
  if (bytes > LIMITS.maxBytes) err("document_too_large", `Dokument zu groß (${bytes} Bytes, max. ${LIMITS.maxBytes})`);

  // fields
  const keys = new Set<string>();
  for (const f of doc.fields) {
    if (keys.has(f.key)) err("duplicate_field", `Feld "${f.key}" doppelt`, { field: f.key });
    keys.add(f.key);
    if (f.type === "enum" && !(f.options && f.options.length)) err("enum_without_options", `Feld "${f.key}" vom Typ enum braucht options`, { field: f.key });
    if (f.pattern) {
      try {
        new RegExp(f.pattern, "u");
      } catch {
        err("invalid_pattern", `Feld "${f.key}": ungültiger regulärer Ausdruck`, { field: f.key });
      }
    }
  }

  // pages + nodes
  const pageIds = new Set<string>();
  const nodeIds = new Set<string>();
  let count = 0;
  const { widthMm, heightMm } = designSize(doc);
  for (const page of doc.pages) {
    if (pageIds.has(page.id)) err("duplicate_page_id", `Seiten-ID "${page.id}" doppelt`, { pageId: page.id });
    pageIds.add(page.id);
    walkNodes(page.root, (n, depth, parent) => {
      count++;
      const where = { nodeId: n.id, pageId: page.id };
      if (nodeIds.has(n.id)) err("duplicate_id", `Knoten-ID "${n.id}" doppelt`, where);
      nodeIds.add(n.id);
      if (depth > LIMITS.maxDepth) err("too_deep", `Verschachtelung tiefer als ${LIMITS.maxDepth}`, where);
      if (parent) {
        if (parent.layout.mode === "absolute") {
          if (!n.box) err("box_required", `Knoten "${n.id}" braucht "box" (Eltern-Rahmen ist absolute)`, where);
          if (n.flex) err("placement_mismatch", `Knoten "${n.id}": "flex" in absolute-Rahmen nicht erlaubt`, where);
        } else {
          if (n.box) err("placement_mismatch", `Knoten "${n.id}": "box" in flow-Rahmen nicht erlaubt`, where);
          if (n.rotation !== undefined && ![0, 90, 180, 270, -90, -180, -270, 360, -360].includes(n.rotation)) {
            err("invalid_rotation", `Knoten "${n.id}": in flow-Rahmen nur 0/90/180/270°`, where);
          }
        }
      }
      if (n.visibleWhen) {
        const fs: string[] = [];
        conditionFields(n.visibleWhen, fs);
        for (const f of fs) {
          const root = f.split(".")[0]!;
          if (!keys.has(root) && !["copy", "record", "page", "counter", "printer", "media", "user", "job", "now", "today"].includes(root)) {
            err("unknown_reference", `Bedingung verweist auf unbekanntes Feld "${f}"`, where);
          }
        }
      }
      const check = (s: string) => diags.push(...checkTemplate(s, keys, where));
      switch (n.type) {
        case "text":
          if (typeof n.content === "string") check(n.content);
          else n.content.forEach((s) => check(s.text));
          if (n.fit?.minSizeMm && n.fit.maxSizeMm && n.fit.minSizeMm > n.fit.maxSizeMm) err("invalid_fit", "fit.minSizeMm > fit.maxSizeMm", where);
          break;
        case "barcode":
          check(n.value);
          break;
        case "image":
          if ("binding" in n.source) check(n.source.binding);
          break;
        case "table":
          if (Array.isArray(n.rows)) n.rows.forEach((r) => r.forEach(check));
          else check(n.rows.binding);
          break;
        case "component":
          if (n.fieldMap) Object.values(n.fieldMap).forEach(check);
          break;
        case "cableFlag": {
          if (typeof n.cableDiameterMm === "string") check(n.cableDiameterMm);
          const d = typeof n.cableDiameterMm === "number" ? n.cableDiameterMm : NaN;
          if (Number.isFinite(d)) {
            // Static estimate using the design size (exact check after layout in the renderer).
            const axis = n.axis ?? (widthMm >= heightMm ? "horizontal" : "vertical");
            const L = axis === "horizontal" ? widthMm : heightMm;
            const face = (L - (Math.PI * d + (n.wrapAllowanceMm ?? 1))) / 2;
            if (face < 6) err("cable_flag_too_short", `Fahnenfläche nur ${face.toFixed(1)} mm (< 6 mm)`, { ...where, details: { faceMm: face } });
          }
          break;
        }
      }
    });
  }
  if (count > LIMITS.maxNodes) err("too_many_nodes", `Mehr als ${LIMITS.maxNodes} Knoten (${count})`);
  if (doc.size.mode === "flexible") {
    const s = doc.size;
    if (s.minWidthMm && s.maxWidthMm && s.minWidthMm > s.maxWidthMm) err("invalid_size", "minWidthMm > maxWidthMm");
    if (s.minHeightMm && s.maxHeightMm && s.minHeightMm > s.maxHeightMm) err("invalid_size", "minHeightMm > maxHeightMm");
    if (s.autoLength && s.autoLength.minMm > s.autoLength.maxMm) err("invalid_size", "autoLength.minMm > autoLength.maxMm");
  }
  return diags;
}

// ---------------------------------------------------------------------------------------------
// Data validation

const isBlank = (v: unknown) => v === undefined || v === null || v === "";

export function validateData(doc: Pick<LabelDocument, "fields">, data: Record<string, unknown>): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const e = (f: FieldDef, code: string, message: string) => diags.push({ severity: "error", code, message, field: f.key });
  for (const f of doc.fields) {
    const v = data[f.key] ?? f.default;
    if (isBlank(v) || (f.type === "rows" && Array.isArray(v) && v.length === 0)) {
      if (f.required) e(f, "required", `${f.label}: Pflichtfeld`);
      continue;
    }
    switch (f.type) {
      case "text":
      case "multiline":
      case "url": {
        if (typeof v !== "string" && typeof v !== "number") {
          e(f, "type", `${f.label}: Text erwartet`);
          break;
        }
        const s = String(v);
        if (f.type === "text" && s.includes("\n")) e(f, "type", `${f.label}: einzeiliger Text erwartet`);
        if (f.type === "url" && !/^[a-z][a-z0-9+.-]*:/i.test(s)) e(f, "type", `${f.label}: URL erwartet`);
        const len = Array.from(s).length;
        if ((f.minLength !== undefined && len < f.minLength) || (f.maxLength !== undefined && len > f.maxLength)) e(f, "length", `${f.label}: Länge außerhalb ${f.minLength ?? 0}..${f.maxLength ?? "∞"}`);
        if (f.pattern) {
          try {
            if (!new RegExp(`^(?:${f.pattern})$`, "u").test(s)) e(f, "pattern", `${f.label}: entspricht nicht dem Muster`);
          } catch {
            /* reported by validateDocument */
          }
        }
        break;
      }
      case "number":
      case "integer": {
        const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.replace(",", ".")) : NaN;
        if (!Number.isFinite(n) || (f.type === "integer" && !Number.isInteger(n))) {
          e(f, "type", `${f.label}: ${f.type === "integer" ? "Ganzzahl" : "Zahl"} erwartet`);
          break;
        }
        if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) e(f, "range", `${f.label}: außerhalb ${f.min ?? "−∞"}..${f.max ?? "∞"}`);
        break;
      }
      case "boolean":
        if (typeof v !== "boolean") e(f, "type", `${f.label}: true/false erwartet`);
        break;
      case "date":
        if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) e(f, "type", `${f.label}: Datum JJJJ-MM-TT erwartet`);
        break;
      case "datetime":
        if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(v) || Number.isNaN(Date.parse(v))) e(f, "type", `${f.label}: ISO-8601-Zeitpunkt erwartet`);
        break;
      case "enum":
        if (typeof v !== "string" || !(f.options ?? []).some((o) => o.value === v)) e(f, "option", `${f.label}: ungültige Auswahl`);
        break;
      case "image": {
        const ok =
          (typeof v === "object" && v !== null && typeof (v as { assetId?: unknown }).assetId === "string") ||
          (typeof v === "string" && (/^data:image\/(png|jpeg|webp);base64,/.test(v) || /^https:\/\//.test(v)));
        if (!ok) e(f, "type", `${f.label}: Bild ({assetId}, Data-URL oder HTTPS-URL) erwartet`);
        else if (typeof v === "string" && v.startsWith("data:") && v.length > 5 * 1024 * 1024 * 1.37) e(f, "length", `${f.label}: Bild größer als 5 MB`);
        break;
      }
      case "rows":
        if (!Array.isArray(v) || !v.every((r) => Array.isArray(r) && r.every((c) => typeof c === "string"))) e(f, "type", `${f.label}: Tabelle (string[][]) erwartet`);
        break;
    }
  }
  return diags;
}
