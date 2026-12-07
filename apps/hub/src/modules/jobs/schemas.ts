import { z } from "zod";

export const PolicySchema = z.enum(["hold", "fit", "fill", "ignore"]);

export const PrintBodySchema = z
  .object({
    template: z.string().min(1).max(200).optional(),
    document: z.unknown().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    records: z.array(z.record(z.string(), z.unknown())).max(1000).optional(),
    printer: z.string().optional(),
    target: z.string().optional(),
    copies: z.number().int().min(1).max(999).optional(),
    policy: PolicySchema.optional(),
    confirmWarnings: z.boolean().optional(),
    priority: z.number().int().min(-10).max(10).optional(),
    title: z.string().max(200).optional(),
    dryRun: z.boolean().optional(),
    /** D-102: lets the studio mark quick prints (`quick`); only honoured for session users */
    source: z.enum(["quick", "studio"]).optional(),
  })
  .refine((b) => (b.template ? 1 : 0) + (b.document !== undefined ? 1 : 0) === 1, {
    message: "genau eins von template/document angeben",
    path: ["template"],
  })
  .refine((b) => !(b.printer && b.target), {
    message: "höchstens eins von printer/target",
    path: ["printer"],
  })
  .refine((b) => !(b.data && b.records), { message: "höchstens eins von data/records", path: ["data"] });
export type PrintBody = z.infer<typeof PrintBodySchema>;

/** POST /print/batch (D-169): a label set – up to 100 print requests created together. */
export const BatchBodySchema = z.object({
  title: z.string().max(200).optional(),
  items: z.array(PrintBodySchema).min(1).max(100),
  /** default for items that do not set it */
  confirmWarnings: z.boolean().optional(),
});
export type BatchBody = z.infer<typeof BatchBodySchema>;

export const RenderBodySchema = z
  .object({
    template: z.string().min(1).max(200).optional(),
    document: z.unknown().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    records: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
    printer: z.string().optional(),
    copies: z.number().int().min(1).max(999).optional(),
    policy: PolicySchema.optional(),
    dpi: z.number().int().min(100).max(600).optional(),
  })
  .refine((b) => (b.template ? 1 : 0) + (b.document !== undefined ? 1 : 0) === 1, {
    message: "genau eins von template/document angeben",
    path: ["template"],
  });
export type RenderBody = z.infer<typeof RenderBodySchema>;

export const ReleaseBodySchema = z.object({
  policy: z.enum(["fit", "fill", "ignore"]).optional(),
  confirm: z.literal(true),
});
export const ReprintBodySchema = z.object({
  confirm: z.literal(true),
  fromLabel: z.number().int().min(0).optional(),
  printer: z.string().optional(),
});

export const JobListQuerySchema = z.object({
  state: z.string().optional(),
  printer: z.string().optional(),
  source: z.string().optional(),
  template: z.string().optional(),
  mine: z.coerce.boolean().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

/** POST /render/batch (D-169): previews of a whole label set, as one PDF or as JSON per item. */
export const RenderBatchBodySchema = z.object({
  items: z.array(RenderBodySchema).min(1).max(100),
});

export const BatchListQuerySchema = z.object({
  mine: z.coerce.boolean().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});
