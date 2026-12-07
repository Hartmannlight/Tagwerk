// Normative types of the document format `tagwerk.label/1` (spec 03).
// The Zod schemas in schema.ts are the validation source and are typed against these interfaces.

export type Mm = number;
export type Percent = `${number}%`;
export type Length = Mm | Percent;
export type Sides = Mm | [Mm, Mm] | [Mm, Mm, Mm, Mm];
export type Dash = [Mm, Mm];

export const FORMAT_ID = "tagwerk.label/1" as const;

export interface LabelDocument {
  format: typeof FORMAT_ID;
  meta?: { name?: string; description?: string };
  size: SizeSpec;
  orientation?: "any" | "landscape" | "portrait";
  fields: FieldDef[];
  pages: Page[];
  defaults?: Defaults;
  assets?: Record<string, EmbeddedAsset>;
}

export interface EmbeddedAsset {
  kind: "font" | "image";
  mime: string;
  dataBase64: string;
}

export type SizeSpec =
  | { mode: "fixed"; widthMm: Mm; heightMm: Mm }
  | {
      mode: "flexible";
      designWidthMm: Mm;
      designHeightMm: Mm;
      minWidthMm?: Mm;
      maxWidthMm?: Mm;
      minHeightMm?: Mm;
      maxHeightMm?: Mm;
      autoLength?: { minMm: Mm; maxMm: Mm };
    };

export interface Page {
  id: string;
  name?: string;
  root: FrameNode;
}

export interface Defaults {
  font?: FontRef;
  textSizeMm?: Mm;
  lineHeight?: number;
  padding?: Sides;
  barcodeQuietZoneModules?: number;
}

export type LabelNode =
  | FrameNode
  | TextNode
  | BarcodeNode
  | ImageNode
  | ShapeNode
  | LineNode
  | PathNode
  | TableNode
  | ComponentNode
  | CableFlagNode;

export type NodeType = LabelNode["type"];

export interface NodeBase {
  id: string;
  name?: string;
  visibleWhen?: Condition;
  invert?: boolean;
  locked?: boolean;
  flex?: FlexItem;
  box?: AbsBox;
  rotation?: number;
}

export interface FlexItem {
  grow?: number;
  shrink?: number;
  basis?: Length | "auto";
  minWidth?: Length;
  maxWidth?: Length;
  minHeight?: Length;
  maxHeight?: Length;
  alignSelf?: "auto" | "start" | "center" | "end" | "stretch";
  aspectRatio?: number;
  margin?: Sides;
}

export interface AbsBox {
  x: Length;
  y: Length;
  width: Length;
  height: Length;
  anchorX?: "left" | "center" | "right";
  anchorY?: "top" | "middle" | "bottom";
}

export interface Border {
  widthMm: Mm;
  radiusMm?: Mm;
  dash?: Dash;
  sides?: ("top" | "right" | "bottom" | "left")[];
}

export interface FrameNode extends NodeBase {
  type: "frame";
  layout: FlowLayout | AbsoluteLayout;
  padding?: Sides;
  border?: Border;
  fill?: "none" | "black" | "white";
  clip?: boolean;
  children: LabelNode[];
  /**
   * D-171: the children are repeated once per element of a list field, in order, inside this frame's layout.
   * Inside, `{{item.<key>}}` reads the element and `{{repeat.index}}`/`{{repeat.count}}` count from 1.
   */
  repeat?: RepeatSpec;
}

export interface RepeatSpec {
  /** key of a field of type "list" */
  field: string;
  /** at most this many elements are drawn (the rest is reported as repeat_truncated) */
  max?: number;
}

export interface FlowLayout {
  mode: "flow";
  direction: "row" | "column";
  gap?: Mm;
  justify?: "start" | "center" | "end" | "space-between" | "space-around" | "space-evenly";
  align?: "start" | "center" | "end" | "stretch";
  wrap?: boolean;
  dividers?: { widthMm: Mm; dash?: Dash; insetMm?: Mm; role?: "cut" };
}

export interface AbsoluteLayout {
  mode: "absolute";
}

export interface FontRef {
  family: string;
  weight?: number;
  style?: "normal" | "italic";
  assetId?: string;
}

export interface TextStyle {
  font?: FontRef;
  sizeMm?: Mm;
  lineHeight?: number;
  letterSpacingMm?: Mm;
  transform?: "none" | "uppercase" | "lowercase";
  underline?: boolean;
  strike?: boolean;
}

export interface Span {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  scale?: number;
  font?: FontRef;
}

export interface TextFit {
  mode: "none" | "shrink" | "grow" | "both";
  minSizeMm?: Mm;
  maxSizeMm?: Mm;
}

export interface TextNode extends NodeBase {
  type: "text";
  content: string | Span[];
  style?: TextStyle;
  fit?: TextFit;
  wrap?: "word" | "char" | "none";
  maxLines?: number;
  overflow?: "clip" | "ellipsis";
  alignH?: "left" | "center" | "right" | "justify";
  alignV?: "top" | "middle" | "bottom";
  hideWhenEmpty?: boolean;
}

export type Symbology =
  | "qr"
  | "datamatrix"
  | "code128"
  | "gs1-128"
  | "ean13"
  | "ean8"
  | "upca"
  | "code39"
  | "pdf417"
  | "aztec";

export const SYMBOLOGIES_2D: readonly Symbology[] = ["qr", "datamatrix", "pdf417", "aztec"];
export const SQUARE_SYMBOLOGIES: readonly Symbology[] = ["qr", "datamatrix", "aztec"];

export interface BarcodeNode extends NodeBase {
  type: "barcode";
  symbology: Symbology;
  value: string;
  ecc?: "L" | "M" | "Q" | "H";
  quietZoneModules?: number;
  minModuleDots?: number;
  humanReadable?: boolean;
  humanReadableStyle?: TextStyle;
  alignH?: "left" | "center" | "right";
  alignV?: "top" | "middle" | "bottom";
  hideWhenEmpty?: boolean;
}

export type DitherMode = "threshold" | "floyd-steinberg" | "atkinson" | "ordered";

export interface ImageNode extends NodeBase {
  type: "image";
  source: { assetId: string } | { binding: string };
  fit?: "contain" | "cover" | "fill" | "none";
  alignH?: "left" | "center" | "right";
  alignV?: "top" | "middle" | "bottom";
  dither?: DitherMode;
  threshold?: number;
  brightness?: number;
  contrast?: number;
  invertImage?: boolean;
}

export interface Stroke {
  widthMm: Mm;
  dash?: Dash;
}

export interface ShapeNode extends NodeBase {
  type: "shape";
  shape: "rect" | "ellipse";
  fill?: "none" | "black" | "white";
  stroke?: Stroke;
  radiusMm?: Mm;
}

export interface LineNode extends NodeBase {
  type: "line";
  direction: "horizontal" | "vertical" | "diagonal-down" | "diagonal-up";
  widthMm: Mm;
  dash?: Dash;
  cap?: "butt" | "round";
  /** "cut": a line to cut along with scissors/a cutter (D-170) – dashed by default, reported in the layout */
  role?: "cut";
}

export interface PathNode extends NodeBase {
  type: "path";
  d: string;
  viewBox: [number, number, number, number];
  preserveAspect?: boolean;
  fill?: "none" | "black" | "white";
  fillRule?: "nonzero" | "evenodd";
  stroke?: Stroke;
}

export interface TableColumn {
  weight: number;
  alignH?: "left" | "center" | "right";
  header?: string;
}

export interface TableNode extends NodeBase {
  type: "table";
  columns: TableColumn[];
  rows: string[][] | { binding: string };
  style?: TextStyle;
  minSizeMm?: Mm;
  borders?: "none" | "outer" | "all" | "horizontal";
  borderWidthMm?: Mm;
  cellPaddingMm?: Mm;
}

export interface ComponentNode extends NodeBase {
  type: "component";
  componentId: string;
  version: number;
  fieldMap?: Record<string, string>;
}

export interface CableFlagNode extends NodeBase {
  type: "cableFlag";
  /** Mm, or a binding expression such as "{{diameter}}" (see docs/decisions.md DEC-005). */
  cableDiameterMm: Mm | string;
  wrapAllowanceMm?: Mm;
  axis?: "horizontal" | "vertical";
  face: FrameNode;
  faceBRotation?: 0 | 180;
  wrapGuides?: boolean;
}

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { field: string; op: "empty" | "notEmpty" | "truthy" }
  | { field: string; op: "eq" | "neq"; value: string | number | boolean }
  | { labelWidthMm?: { min?: Mm; max?: Mm }; labelHeightMm?: { min?: Mm; max?: Mm } };

export type FieldType =
  | "text"
  | "multiline"
  | "number"
  | "integer"
  | "boolean"
  | "date"
  | "datetime"
  | "enum"
  | "url"
  | "image"
  | "rows"
  | "list";

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  default?: unknown;
  placeholder?: string;
  help?: string;
  options?: { value: string; label: string }[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  sample?: unknown;
  group?: string;
  order?: number;
  sourceHint?: string;
  /** type "list": the fields of one element (no nested lists), D-171 */
  itemFields?: FieldDef[];
}

export interface TemplateMeta {
  id: string;
  name: string;
  description?: string;
  tags: string[];
  favorite: boolean;
  archived: boolean;
  recommendedMediaProfileIds: string[];
  currentVersion: number;
  kind: "template" | "component" | "quickformat";
}

export interface Diagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  nodeId?: string;
  pageId?: string;
  field?: string;
  details?: Record<string, unknown>;
}

export type Locale = "de" | "en";

/** Result of the size resolution (spec 3.8). */
export interface ResolvedSize {
  layoutWidthMm: number;
  /** null = auto length (endless media with autoLength): layout height follows content. */
  layoutHeightMm: number;
  rotation: 0 | 90 | 180 | 270;
  scale: number;
  offsetMm: { x: number; y: number };
  /** Size of the output page on the medium (across head × feed direction). */
  outputWidthMm: number;
  outputHeightMm: number;
  /** Present when the label length follows the content (endless media + autoLength). */
  autoLength?: { minMm: number; maxMm: number };
}

export interface Builtins {
  now: string; // ISO-8601 instant of job creation
  copy?: { index: number; count: number };
  record?: { index: number; count: number };
  page?: { index: number; count: number; name: string };
  counter?: Record<string, string>;
  printer?: { name: string };
  media?: { name: string };
  user?: { name: string };
  job?: { id: string };
}
