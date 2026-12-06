// Template export/import as a single `.tagwerk.json` (spec 6.3, TPL-06): the document with all referenced fonts and
// images embedded (Base64, `document.assets`) plus the referenced components (bausteine) in their bound versions.
import { createHash } from "node:crypto";
import { canonicalJson, parseDocument, type EmbeddedAsset, type LabelDocument } from "@tagwerk/label-format";
import type { BlobStore } from "../../blobs.ts";
import { AppError } from "../../lib/errors.ts";
import type { AssetService } from "../assets/service.ts";
import { references, slugify, type TemplateService } from "./service.ts";

export { references };

export const TRANSFER_FORMAT = "tagwerk.template/1";

export interface TransferComponent {
  id: string;
  version: number;
  name: string;
  document: LabelDocument;
}

export interface TransferFile {
  format: typeof TRANSFER_FORMAT;
  exportedAt: string;
  template: {
    id: string;
    kind: "template" | "component";
    name: string;
    description?: string | null;
    tags: string[];
    version: number;
  };
  document: LabelDocument;
  components: TransferComponent[];
}

export class TemplateTransfer {
  private templates: TemplateService;
  private assets: AssetService;
  private blobs: BlobStore;
  constructor(templates: TemplateService, assets: AssetService, blobs: BlobStore) {
    this.templates = templates;
    this.assets = assets;
    this.blobs = blobs;
  }

  async export(ref: string): Promise<TransferFile> {
    const { template, version, document } = this.templates.resolveRef(ref);
    if (template.kind === "quickformat") throw new AppError(403, "forbidden", "Schnellformate sind eingebaut");
    const components: TransferComponent[] = [];
    const assetIds = new Set<string>();
    const seen = new Set<string>();
    const collect = (doc: LabelDocument) => {
      const r = references(doc);
      r.assets.forEach((a) => assetIds.add(a));
      for (const c of r.components) {
        const key = `${c.id}@${c.version}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const comp = this.templates.resolveRef(key);
        components.push({ id: c.id, version: c.version, name: comp.template.name, document: comp.document });
        collect(comp.document);
      }
    };
    collect(document);
    const assets: Record<string, EmbeddedAsset> = { ...(document.assets ?? {}) };
    for (const id of assetIds) {
      const a = this.assets.get(id);
      if (!a || !this.blobs.has(id)) continue; // bundled-only references resolve on the target hub
      if (a.kind === "font" && this.assets.fonts().find((f) => f.assetId === id)?.source === "bundled") continue;
      assets[id] = { kind: a.kind, mime: a.mime, dataBase64: (await this.blobs.get(id)).toString("base64") };
    }
    return {
      format: TRANSFER_FORMAT,
      exportedAt: new Date().toISOString(),
      template: {
        id: template.id,
        kind: template.kind as "template" | "component",
        name: template.name,
        description: template.description,
        tags: template.tags as string[],
        version,
      },
      document: { ...document, ...(Object.keys(assets).length ? { assets } : {}) },
      components,
    };
  }

  /** Stores embedded assets (hash checked), creates missing components (bound versions are rewritten when the
   * target hub numbers them differently, D-154) and the template (a taken id gets a suffix). */
  import(file: unknown, userId: string | null) {
    const f = file as Partial<TransferFile>;
    if (!f || f.format !== TRANSFER_FORMAT || !f.template || !f.document)
      throw new AppError(422, "validation_failed", `Keine Tagwerk-Vorlagendatei (${TRANSFER_FORMAT})`);
    const store = (doc: LabelDocument): LabelDocument => {
      for (const [id, a] of Object.entries(doc.assets ?? {})) {
        const bytes = Buffer.from(a.dataBase64, "base64");
        const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        if (hash !== id) throw new AppError(422, "validation_failed", `Asset ${id.slice(0, 20)}… beschädigt`);
        if (a.kind === "font") this.assets.upload(new Uint8Array(bytes), userId);
        else this.assets.putImage(new Uint8Array(bytes), a.mime, userId);
      }
      const { assets: _drop, ...rest } = doc;
      return rest as LabelDocument;
    };
    // components first (dependencies before dependants: the file lists them in discovery order, so import in reverse)
    const remap = new Map<string, number>();
    const rebind = (doc: LabelDocument): LabelDocument =>
      JSON.parse(JSON.stringify(doc), (_k, v) => {
        if (v && typeof v === "object" && v.type === "component" && typeof v.componentId === "string") {
          const to = remap.get(`${v.componentId}@${v.version}`);
          if (to !== undefined) return { ...v, version: to };
        }
        return v;
      });
    for (const c of [...(f.components ?? [])].reverse()) {
      const existing = this.templates.get(c.id);
      const doc = rebind(store(c.document));
      if (existing) {
        const same = this.templates.version(c.id, c.version);
        if (same && canonicalJson(same.document) === canonicalJson(doc)) continue;
        // differs or missing: append as a new version of the existing component
        const v = this.templates.appendVersion(c.id, doc, `Import (${c.id}@${c.version})`, userId);
        remap.set(`${c.id}@${c.version}`, v);
      } else {
        this.templates.create({ id: c.id, name: c.name, document: doc, kind: "component", changeNote: "Import" }, userId);
        remap.set(`${c.id}@${c.version}`, 1);
      }
    }
    const doc = rebind(store(f.document as LabelDocument));
    const parsed = parseDocument(doc);
    if (!parsed.ok)
      throw new AppError(422, "validation_failed", "Dokument ungültig", { diagnostics: parsed.diagnostics });
    let id = slugify(f.template.id || f.template.name || "vorlage");
    for (let i = 2; this.templates.get(id); i++) id = `${slugify(f.template.id || "vorlage").slice(0, 60)}-${i}`;
    return this.templates.create(
      {
        id,
        name: f.template.name ?? id,
        description: f.template.description ?? undefined,
        tags: f.template.tags ?? [],
        document: parsed.doc,
        kind: f.template.kind === "component" ? "component" : "template",
        changeNote: "Import",
      },
      userId,
    );
  }
}
