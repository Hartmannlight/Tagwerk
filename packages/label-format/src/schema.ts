import { z } from "zod";
import type * as T from "./types.ts";

// Spec 03: unknown properties are validation errors, except `x-*` extension keys, which are kept.
function obj<S extends z.ZodRawShape>(shape: S) {
  const known = new Set(Object.keys(shape));
  return z
    .object(shape)
    .catchall(z.unknown())
    .superRefine((value, ctx) => {
      for (const key of Object.keys(value as object)) {
        if (!known.has(key) && !key.startsWith("x-")) {
          ctx.addIssue({ code: "custom", message: `Unbekannte Eigenschaft "${key}"`, path: [key], params: { code: "unknown_property" } });
        }
      }
    });
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const MmSchema = z
  .number()
  .refine((n) => Number.isFinite(n), "Zahl muss endlich sein")
  .refine((n) => Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6, "max. 3 Nachkommastellen");
export const PercentSchema = z.string().regex(/^-?\d+(\.\d+)?%$/, "Prozentangabe erwartet, z. B. \"50%\"");
export const LengthSchema = z.union([MmSchema, PercentSchema]);
export const SidesSchema = z.union([MmSchema, z.tuple([MmSchema, MmSchema]), z.tuple([MmSchema, MmSchema, MmSchema, MmSchema])]);
const DashSchema = z.tuple([MmSchema, MmSchema]);
const IdSchema = z.string().regex(ID_RE, "ID muss /^[A-Za-z0-9_-]{1,64}$/ entsprechen");
const alignHV = {
  alignH: z.enum(["left", "center", "right"]).optional(),
  alignV: z.enum(["top", "middle", "bottom"]).optional(),
};

export const FontRefSchema = obj({
  family: z.string().min(1).max(200),
  weight: z.number().int().min(100).max(900).optional(),
  style: z.enum(["normal", "italic"]).optional(),
  assetId: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
});

export const TextStyleSchema = obj({
  font: FontRefSchema.optional(),
  sizeMm: MmSchema.positive().optional(),
  lineHeight: z.number().positive().max(10).optional(),
  letterSpacingMm: MmSchema.optional(),
  transform: z.enum(["none", "uppercase", "lowercase"]).optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
});

const RangeSchema = obj({ min: MmSchema.optional(), max: MmSchema.optional() });

export const ConditionSchema: z.ZodType<T.Condition> = z.lazy(() =>
  z.union([
    obj({ all: z.array(ConditionSchema) }),
    obj({ any: z.array(ConditionSchema) }),
    obj({ not: ConditionSchema }),
    obj({ field: z.string().min(1), op: z.enum(["empty", "notEmpty", "truthy"]) }),
    obj({ field: z.string().min(1), op: z.enum(["eq", "neq"]), value: z.union([z.string(), z.number(), z.boolean()]) }),
    obj({ labelWidthMm: RangeSchema.optional(), labelHeightMm: RangeSchema.optional() }),
  ]),
) as z.ZodType<T.Condition>;

export const FlexItemSchema = obj({
  grow: z.number().min(0).optional(),
  shrink: z.number().min(0).optional(),
  basis: z.union([LengthSchema, z.literal("auto")]).optional(),
  minWidth: LengthSchema.optional(),
  maxWidth: LengthSchema.optional(),
  minHeight: LengthSchema.optional(),
  maxHeight: LengthSchema.optional(),
  alignSelf: z.enum(["auto", "start", "center", "end", "stretch"]).optional(),
  aspectRatio: z.number().positive().optional(),
  margin: SidesSchema.optional(),
});

export const AbsBoxSchema = obj({
  x: LengthSchema,
  y: LengthSchema,
  width: LengthSchema,
  height: LengthSchema,
  anchorX: z.enum(["left", "center", "right"]).optional(),
  anchorY: z.enum(["top", "middle", "bottom"]).optional(),
});

const nodeBase = {
  id: IdSchema,
  name: z.string().max(200).optional(),
  visibleWhen: ConditionSchema.optional(),
  invert: z.boolean().optional(),
  locked: z.boolean().optional(),
  flex: FlexItemSchema.optional(),
  box: AbsBoxSchema.optional(),
  rotation: z.number().min(-360).max(360).optional(),
};

const StrokeSchema = obj({ widthMm: MmSchema.positive(), dash: DashSchema.optional() });

export const NodeSchema: z.ZodType<T.LabelNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    FrameNodeSchema,
    TextNodeSchema,
    BarcodeNodeSchema,
    ImageNodeSchema,
    ShapeNodeSchema,
    LineNodeSchema,
    PathNodeSchema,
    TableNodeSchema,
    ComponentNodeSchema,
    CableFlagNodeSchema,
  ]),
) as z.ZodType<T.LabelNode>;

export const FrameNodeSchema = obj({
  ...nodeBase,
  type: z.literal("frame"),
  layout: z.discriminatedUnion("mode", [
    obj({
      mode: z.literal("flow"),
      direction: z.enum(["row", "column"]),
      gap: MmSchema.min(0).optional(),
      justify: z.enum(["start", "center", "end", "space-between", "space-around", "space-evenly"]).optional(),
      align: z.enum(["start", "center", "end", "stretch"]).optional(),
      wrap: z.boolean().optional(),
      dividers: obj({ widthMm: MmSchema.positive(), dash: DashSchema.optional(), insetMm: MmSchema.optional(), role: z.literal("cut").optional() }).optional(),
    }),
    obj({ mode: z.literal("absolute") }),
  ]),
  padding: SidesSchema.optional(),
  border: obj({
    widthMm: MmSchema.positive(),
    radiusMm: MmSchema.min(0).optional(),
    dash: DashSchema.optional(),
    sides: z.array(z.enum(["top", "right", "bottom", "left"])).optional(),
  }).optional(),
  fill: z.enum(["none", "black", "white"]).optional(),
  clip: z.boolean().optional(),
  get children() {
    return z.array(NodeSchema);
  },
  repeat: obj({ field: z.string().min(1), max: z.number().int().min(1).max(200).optional() }).optional(),
});

const SpanSchema = obj({
  text: z.string(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  scale: z.number().positive().max(10).optional(),
  font: FontRefSchema.optional(),
});

export const TextNodeSchema = obj({
  ...nodeBase,
  type: z.literal("text"),
  content: z.union([z.string(), z.array(SpanSchema)]),
  style: TextStyleSchema.optional(),
  fit: obj({
    mode: z.enum(["none", "shrink", "grow", "both"]),
    minSizeMm: MmSchema.positive().optional(),
    maxSizeMm: MmSchema.positive().optional(),
  }).optional(),
  wrap: z.enum(["word", "char", "none"]).optional(),
  maxLines: z.number().int().positive().optional(),
  overflow: z.enum(["clip", "ellipsis"]).optional(),
  alignH: z.enum(["left", "center", "right", "justify"]).optional(),
  alignV: z.enum(["top", "middle", "bottom"]).optional(),
  hideWhenEmpty: z.boolean().optional(),
});

export const BarcodeNodeSchema = obj({
  ...nodeBase,
  type: z.literal("barcode"),
  symbology: z.enum(["qr", "datamatrix", "code128", "gs1-128", "ean13", "ean8", "upca", "code39", "pdf417", "aztec"]),
  value: z.string(),
  ecc: z.enum(["L", "M", "Q", "H"]).optional(),
  quietZoneModules: z.number().int().min(0).max(50).optional(),
  minModuleDots: z.number().int().min(1).max(50).optional(),
  humanReadable: z.boolean().optional(),
  humanReadableStyle: TextStyleSchema.optional(),
  ...alignHV,
  hideWhenEmpty: z.boolean().optional(),
});

export const ImageNodeSchema = obj({
  ...nodeBase,
  type: z.literal("image"),
  source: z.union([obj({ assetId: z.string().min(1) }), obj({ binding: z.string().min(1) })]),
  fit: z.enum(["contain", "cover", "fill", "none"]).optional(),
  ...alignHV,
  dither: z.enum(["threshold", "floyd-steinberg", "atkinson", "ordered"]).optional(),
  threshold: z.number().int().min(0).max(255).optional(),
  brightness: z.number().min(-100).max(100).optional(),
  contrast: z.number().min(-100).max(100).optional(),
  invertImage: z.boolean().optional(),
});

export const ShapeNodeSchema = obj({
  ...nodeBase,
  type: z.literal("shape"),
  shape: z.enum(["rect", "ellipse"]),
  fill: z.enum(["none", "black", "white"]).optional(),
  stroke: StrokeSchema.optional(),
  radiusMm: MmSchema.min(0).optional(),
});

export const LineNodeSchema = obj({
  ...nodeBase,
  type: z.literal("line"),
  direction: z.enum(["horizontal", "vertical", "diagonal-down", "diagonal-up"]),
  widthMm: MmSchema.positive(),
  dash: DashSchema.optional(),
  cap: z.enum(["butt", "round"]).optional(),
  role: z.literal("cut").optional(),
});

export const PathNodeSchema = obj({
  ...nodeBase,
  type: z.literal("path"),
  d: z.string().min(1).max(200_000),
  viewBox: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]),
  preserveAspect: z.boolean().optional(),
  fill: z.enum(["none", "black", "white"]).optional(),
  fillRule: z.enum(["nonzero", "evenodd"]).optional(),
  stroke: StrokeSchema.optional(),
});

export const TableNodeSchema = obj({
  ...nodeBase,
  type: z.literal("table"),
  columns: z
    .array(obj({ weight: z.number().positive(), alignH: z.enum(["left", "center", "right"]).optional(), header: z.string().optional() }))
    .min(1)
    .max(20),
  rows: z.union([z.array(z.array(z.string())), obj({ binding: z.string().min(1) })]),
  style: TextStyleSchema.optional(),
  minSizeMm: MmSchema.positive().optional(),
  borders: z.enum(["none", "outer", "all", "horizontal"]).optional(),
  borderWidthMm: MmSchema.positive().optional(),
  cellPaddingMm: MmSchema.min(0).optional(),
});

export const ComponentNodeSchema = obj({
  ...nodeBase,
  type: z.literal("component"),
  componentId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  version: z.number().int().positive(),
  fieldMap: z.record(z.string(), z.string()).optional(),
});

export const CableFlagNodeSchema = obj({
  ...nodeBase,
  type: z.literal("cableFlag"),
  cableDiameterMm: z.union([MmSchema.positive(), z.string().min(1)]),
  wrapAllowanceMm: MmSchema.min(0).optional(),
  axis: z.enum(["horizontal", "vertical"]).optional(),
  get face() {
    return FrameNodeSchema;
  },
  faceBRotation: z.union([z.literal(0), z.literal(180)]).optional(),
  wrapGuides: z.boolean().optional(),
});

const fieldDefShape = {
  key: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, "Feldschlüssel muss /^[a-z][a-z0-9_]{0,63}$/ entsprechen"),
  label: z.string().min(1).max(200),
  type: z.enum(["text", "multiline", "number", "integer", "boolean", "date", "datetime", "enum", "url", "image", "rows", "list"]),
  required: z.boolean(),
  default: z.unknown().optional(),
  placeholder: z.string().optional(),
  help: z.string().optional(),
  options: z.array(obj({ value: z.string(), label: z.string() })).optional(),
  pattern: z.string().optional(),
  minLength: z.number().int().min(0).optional(),
  maxLength: z.number().int().min(0).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  sample: z.unknown().optional(),
  group: z.string().optional(),
  order: z.number().optional(),
  sourceHint: z.string().optional(),
};
const ItemFieldSchema = obj(fieldDefShape);
export const FieldDefSchema = obj({ ...fieldDefShape, itemFields: z.array(ItemFieldSchema).max(50).optional() });

export const SizeSpecSchema = z.discriminatedUnion("mode", [
  obj({ mode: z.literal("fixed"), widthMm: MmSchema.positive(), heightMm: MmSchema.positive() }),
  obj({
    mode: z.literal("flexible"),
    designWidthMm: MmSchema.positive(),
    designHeightMm: MmSchema.positive(),
    minWidthMm: MmSchema.positive().optional(),
    maxWidthMm: MmSchema.positive().optional(),
    minHeightMm: MmSchema.positive().optional(),
    maxHeightMm: MmSchema.positive().optional(),
    autoLength: obj({ minMm: MmSchema.positive(), maxMm: MmSchema.positive() }).optional(),
  }),
]);

export const PageSchema = obj({
  id: IdSchema,
  name: z.string().max(200).optional(),
  root: FrameNodeSchema,
});

export const DefaultsSchema = obj({
  font: FontRefSchema.optional(),
  textSizeMm: MmSchema.positive().optional(),
  lineHeight: z.number().positive().max(10).optional(),
  padding: SidesSchema.optional(),
  barcodeQuietZoneModules: z.number().int().min(0).max(50).optional(),
});

export const EmbeddedAssetSchema = obj({
  kind: z.enum(["font", "image"]),
  mime: z.string(),
  dataBase64: z.string(),
});

export const LabelDocumentSchema = obj({
  format: z.literal("tagwerk.label/1"),
  meta: obj({ name: z.string().max(200).optional(), description: z.string().max(2000).optional() }).optional(),
  size: SizeSpecSchema,
  orientation: z.enum(["any", "landscape", "portrait"]).optional(),
  fields: z.array(FieldDefSchema),
  pages: z.array(PageSchema).min(1).max(20),
  defaults: DefaultsSchema.optional(),
  assets: z.record(z.string(), EmbeddedAssetSchema).optional(),
}) as unknown as z.ZodType<T.LabelDocument>;

export const DiagnosticSchema = z.object({
  severity: z.enum(["error", "warning", "info"]),
  code: z.string(),
  message: z.string(),
  nodeId: z.string().optional(),
  pageId: z.string().optional(),
  field: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

/** JSON-Schema export (for OpenAPI, MCP, LLM structured output, Rust codegen). */
export function labelDocumentJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(LabelDocumentSchema, { target: "draft-2020-12", unrepresentable: "any", cycles: "ref", io: "input" }) as Record<string, unknown>;
}
