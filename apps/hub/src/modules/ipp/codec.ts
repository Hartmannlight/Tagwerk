// IPP/1.1 + 2.0 message encoding (RFC 8010, spec 9.1). Own implementation, no CUPS.

export const Tag = {
  // delimiters
  operation: 0x01,
  job: 0x02,
  end: 0x03,
  printer: 0x04,
  unsupported: 0x05,
  // out-of-band
  unsupportedValue: 0x10,
  unknown: 0x12,
  noValue: 0x13,
  // integer types
  integer: 0x21,
  boolean: 0x22,
  enum: 0x23,
  // octet-string types
  octetString: 0x30,
  dateTime: 0x31,
  resolution: 0x32,
  rangeOfInteger: 0x33,
  begCollection: 0x34,
  textWithLanguage: 0x35,
  nameWithLanguage: 0x36,
  endCollection: 0x37,
  // character-string types
  text: 0x41,
  name: 0x42,
  keyword: 0x44,
  uri: 0x45,
  uriScheme: 0x46,
  charset: 0x47,
  naturalLanguage: 0x48,
  mimeMediaType: 0x49,
  memberAttrName: 0x4a,
} as const;

export const Op = {
  printJob: 0x0002,
  validateJob: 0x0004,
  createJob: 0x0005,
  sendDocument: 0x0006,
  cancelJob: 0x0008,
  getJobAttributes: 0x0009,
  getJobs: 0x000a,
  getPrinterAttributes: 0x000b,
  cancelMyJobs: 0x0039,
  closeJob: 0x003b,
  identifyPrinter: 0x003c,
} as const;

export const Status = {
  ok: 0x0000,
  okIgnoredOrSubstituted: 0x0001,
  clientErrorBadRequest: 0x0400,
  clientErrorForbidden: 0x0401,
  clientErrorNotAuthenticated: 0x0402,
  clientErrorNotPossible: 0x0404,
  clientErrorNotFound: 0x0406,
  clientErrorRequestEntityTooLarge: 0x0409,
  clientErrorAttributesOrValuesNotSupported: 0x040b,
  clientErrorDocumentFormatNotSupported: 0x040a,
  clientErrorCompressionNotSupported: 0x040f,
  clientErrorDocumentFormatError: 0x0410,
  serverErrorInternalError: 0x0500,
  serverErrorOperationNotSupported: 0x0501,
  serverErrorVersionNotSupported: 0x0503,
  serverErrorNotAcceptingJobs: 0x0506,
  serverErrorMultipleDocumentJobsNotSupported: 0x0509,
} as const;

export interface Resolution {
  x: number;
  y: number;
  /** 3 = dots per inch, 4 = dots per cm */
  units: 3 | 4;
}
export interface Range {
  lower: number;
  upper: number;
}
export type Collection = IppAttribute[];

export type IppValue =
  | { tag: typeof Tag.integer | typeof Tag.enum; value: number }
  | { tag: typeof Tag.boolean; value: boolean }
  | { tag: typeof Tag.resolution; value: Resolution }
  | { tag: typeof Tag.rangeOfInteger; value: Range }
  | { tag: typeof Tag.begCollection; value: Collection }
  | { tag: typeof Tag.dateTime; value: Date }
  | { tag: typeof Tag.textWithLanguage | typeof Tag.nameWithLanguage; value: string; lang: string }
  | { tag: typeof Tag.unsupportedValue | typeof Tag.unknown | typeof Tag.noValue; value: null }
  /** every other tag: string (character-string types) or raw bytes (octetString and unknown tags) */
  | { tag: number; value: string | Buffer };

export interface IppAttribute {
  name: string;
  values: IppValue[];
}
export interface IppGroup {
  tag: number;
  attributes: IppAttribute[];
}
export interface IppMessage {
  version: { major: number; minor: number };
  /** operation-id (request) or status-code (response) */
  code: number;
  requestId: number;
  groups: IppGroup[];
}

export class IppParseError extends Error {}
/** Thrown when the buffer ends before the attribute section does (caller reads more). */
export class IppIncomplete extends Error {}

const STRING_TAGS = new Set<number>([
  Tag.text,
  Tag.name,
  Tag.keyword,
  Tag.uri,
  Tag.uriScheme,
  Tag.charset,
  Tag.naturalLanguage,
  Tag.mimeMediaType,
  Tag.memberAttrName,
]);

// ---------------------------------------------------------------------------------------------
// Decoding

class Reader {
  pos = 0;
  private b: Buffer;
  constructor(b: Buffer) {
    this.b = b;
  }
  need(n: number) {
    if (this.pos + n > this.b.length) throw new IppIncomplete();
  }
  u8() {
    this.need(1);
    return this.b[this.pos++]!;
  }
  u16() {
    this.need(2);
    const v = this.b.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  i32() {
    this.need(4);
    const v = this.b.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  bytes(n: number) {
    this.need(n);
    const v = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
  peek() {
    this.need(1);
    return this.b[this.pos]!;
  }
}

function decodeValue(tag: number, raw: Buffer): IppValue {
  switch (tag) {
    case Tag.integer:
    case Tag.enum:
      if (raw.length !== 4) throw new IppParseError(`integer of length ${raw.length}`);
      return { tag, value: raw.readInt32BE(0) };
    case Tag.boolean:
      if (raw.length !== 1) throw new IppParseError("boolean length");
      return { tag, value: raw[0] !== 0 };
    case Tag.resolution:
      if (raw.length !== 9) throw new IppParseError("resolution length");
      return { tag, value: { x: raw.readInt32BE(0), y: raw.readInt32BE(4), units: raw[8] === 4 ? 4 : 3 } };
    case Tag.rangeOfInteger:
      if (raw.length !== 8) throw new IppParseError("range length");
      return { tag, value: { lower: raw.readInt32BE(0), upper: raw.readInt32BE(4) } };
    case Tag.dateTime: {
      if (raw.length !== 11) throw new IppParseError("dateTime length");
      const sign = raw[8] === 0x2d ? -1 : 1;
      const offMin = sign * (raw[9]! * 60 + raw[10]!);
      const utc = Date.UTC(raw.readUInt16BE(0), raw[2]! - 1, raw[3]!, raw[4]!, raw[5]!, raw[6]!, raw[7]! * 100);
      return { tag, value: new Date(utc - offMin * 60_000) };
    }
    case Tag.textWithLanguage:
    case Tag.nameWithLanguage: {
      const l = raw.readUInt16BE(0);
      const lang = raw.subarray(2, 2 + l).toString("utf8");
      const tl = raw.readUInt16BE(2 + l);
      return { tag, value: raw.subarray(4 + l, 4 + l + tl).toString("utf8"), lang };
    }
    case Tag.unsupportedValue:
    case Tag.unknown:
    case Tag.noValue:
      return { tag, value: null };
    default:
      return STRING_TAGS.has(tag) ? { tag, value: raw.toString("utf8") } : { tag, value: Buffer.from(raw) };
  }
}

/** Reads the members of a collection; the reader stands after the begCollection value. */
function decodeCollection(r: Reader): Collection {
  const members: Collection = [];
  let current: IppAttribute | null = null;
  for (;;) {
    const tag = r.u8();
    const name = r.bytes(r.u16()).toString("utf8");
    const raw = r.bytes(r.u16());
    if (tag === Tag.endCollection) return members;
    if (tag === Tag.memberAttrName) {
      if (name) throw new IppParseError("memberAttrName with a name");
      current = { name: raw.toString("utf8"), values: [] };
      members.push(current);
      continue;
    }
    if (!current) throw new IppParseError("collection value without member name");
    current.values.push(tag === Tag.begCollection ? { tag, value: decodeCollection(r) } : decodeValue(tag, raw));
  }
}

/** Decodes the header and attribute groups; `offset` is where document data starts. */
export function decodeMessage(buf: Buffer): { message: IppMessage; offset: number } {
  const r = new Reader(buf);
  const major = r.u8();
  const minor = r.u8();
  const code = r.u16();
  const requestId = r.i32();
  const groups: IppGroup[] = [];
  let group: IppGroup | null = null;
  let attr: IppAttribute | null = null;
  for (;;) {
    const tag = r.u8();
    if (tag === Tag.end) break;
    if (tag < 0x10) {
      group = { tag, attributes: [] };
      groups.push(group);
      attr = null;
      continue;
    }
    if (!group) throw new IppParseError("attribute outside of a group");
    const name = r.bytes(r.u16()).toString("utf8");
    const raw = r.bytes(r.u16());
    const value = tag === Tag.begCollection ? { tag, value: decodeCollection(r) } : decodeValue(tag, raw);
    if (name) {
      attr = { name, values: [value as IppValue] };
      group.attributes.push(attr);
    } else {
      if (!attr) throw new IppParseError("additional value without attribute");
      attr.values.push(value as IppValue);
    }
  }
  return { message: { version: { major, minor }, code, requestId, groups }, offset: r.pos };
}

// ---------------------------------------------------------------------------------------------
// Encoding

function str(s: string) {
  return Buffer.from(s, "utf8");
}

function encodeRaw(v: IppValue): Buffer {
  switch (v.tag) {
    case Tag.integer:
    case Tag.enum: {
      const b = Buffer.alloc(4);
      b.writeInt32BE(v.value as number);
      return b;
    }
    case Tag.boolean:
      return Buffer.from([(v.value as boolean) ? 1 : 0]);
    case Tag.resolution: {
      const r = v.value as Resolution;
      const b = Buffer.alloc(9);
      b.writeInt32BE(r.x, 0);
      b.writeInt32BE(r.y, 4);
      b[8] = r.units;
      return b;
    }
    case Tag.rangeOfInteger: {
      const r = v.value as Range;
      const b = Buffer.alloc(8);
      b.writeInt32BE(r.lower, 0);
      b.writeInt32BE(r.upper, 4);
      return b;
    }
    case Tag.dateTime: {
      const d = v.value as Date;
      const b = Buffer.alloc(11);
      b.writeUInt16BE(d.getUTCFullYear(), 0);
      b[2] = d.getUTCMonth() + 1;
      b[3] = d.getUTCDate();
      b[4] = d.getUTCHours();
      b[5] = d.getUTCMinutes();
      b[6] = d.getUTCSeconds();
      b[7] = Math.floor(d.getUTCMilliseconds() / 100);
      b[8] = 0x2b; // '+'
      return b;
    }
    case Tag.textWithLanguage:
    case Tag.nameWithLanguage: {
      const lang = str((v as { lang: string }).lang);
      const text = str(v.value as string);
      const b = Buffer.alloc(4 + lang.length + text.length);
      b.writeUInt16BE(lang.length, 0);
      lang.copy(b, 2);
      b.writeUInt16BE(text.length, 2 + lang.length);
      text.copy(b, 4 + lang.length);
      return b;
    }
    case Tag.unsupportedValue:
    case Tag.unknown:
    case Tag.noValue:
      return Buffer.alloc(0);
    default:
      return typeof v.value === "string" ? str(v.value) : (v.value as Buffer);
  }
}

function field(out: Buffer[], tag: number, name: string, raw: Buffer) {
  const n = str(name);
  const h = Buffer.alloc(3);
  h[0] = tag;
  h.writeUInt16BE(n.length, 1);
  const l = Buffer.alloc(2);
  l.writeUInt16BE(raw.length);
  out.push(h, n, l, raw);
}

function encodeValue(out: Buffer[], name: string, v: IppValue) {
  if (v.tag === Tag.begCollection) {
    field(out, Tag.begCollection, name, Buffer.alloc(0));
    for (const m of v.value as Collection) {
      field(out, Tag.memberAttrName, "", str(m.name));
      for (const mv of m.values) encodeValue(out, "", mv);
    }
    field(out, Tag.endCollection, "", Buffer.alloc(0));
    return;
  }
  field(out, v.tag, name, encodeRaw(v));
}

export function encodeMessage(m: IppMessage): Buffer {
  const out: Buffer[] = [];
  const h = Buffer.alloc(8);
  h[0] = m.version.major;
  h[1] = m.version.minor;
  h.writeUInt16BE(m.code, 2);
  h.writeInt32BE(m.requestId, 4);
  out.push(h);
  for (const g of m.groups) {
    out.push(Buffer.from([g.tag]));
    for (const a of g.attributes) a.values.forEach((v, i) => encodeValue(out, i === 0 ? a.name : "", v));
  }
  out.push(Buffer.from([Tag.end]));
  return Buffer.concat(out);
}

// ---------------------------------------------------------------------------------------------
// Helpers to build attributes

const many = <T>(v: T | readonly T[]): readonly T[] => (Array.isArray(v) ? v : [v as T]);

export const A = {
  int: (name: string, v: number | readonly number[]): IppAttribute => ({
    name,
    values: many(v).map((value) => ({ tag: Tag.integer, value })),
  }),
  enum: (name: string, v: number | readonly number[]): IppAttribute => ({
    name,
    values: many(v).map((value) => ({ tag: Tag.enum, value })),
  }),
  bool: (name: string, value: boolean): IppAttribute => ({ name, values: [{ tag: Tag.boolean, value }] }),
  str: (tag: number, name: string, v: string | readonly string[]): IppAttribute => ({
    name,
    values: many(v).map((value) => ({ tag, value })),
  }),
  kw: (name: string, v: string | readonly string[]) => A.str(Tag.keyword, name, v),
  text: (name: string, v: string | readonly string[]) => A.str(Tag.text, name, v),
  name: (name: string, v: string | readonly string[]) => A.str(Tag.name, name, v),
  uri: (name: string, v: string | readonly string[]) => A.str(Tag.uri, name, v),
  mime: (name: string, v: string | readonly string[]) => A.str(Tag.mimeMediaType, name, v),
  res: (name: string, v: Resolution | readonly Resolution[]): IppAttribute => ({
    name,
    values: many(v).map((value) => ({ tag: Tag.resolution, value })),
  }),
  range: (name: string, lower: number, upper: number): IppAttribute => ({
    name,
    values: [{ tag: Tag.rangeOfInteger, value: { lower, upper } }],
  }),
  col: (name: string, v: Collection | readonly Collection[]): IppAttribute => ({
    name,
    values: (v.length && Array.isArray(v[0]) ? (v as Collection[]) : [v as Collection]).map((value) => ({
      tag: Tag.begCollection,
      value,
    })),
  }),
  date: (name: string, value: Date): IppAttribute => ({ name, values: [{ tag: Tag.dateTime, value }] }),
  noValue: (name: string): IppAttribute => ({ name, values: [{ tag: Tag.noValue, value: null }] }),
};

// ---------------------------------------------------------------------------------------------
// Reading attributes of a request

export function group(m: IppMessage, tag: number): IppGroup | undefined {
  return m.groups.find((g) => g.tag === tag);
}
export function attr(g: IppGroup | undefined, name: string): IppAttribute | undefined {
  return g?.attributes.find((a) => a.name === name);
}
export function first(g: IppGroup | undefined, name: string): IppValue["value"] | undefined {
  return attr(g, name)?.values[0]?.value;
}
export function member(c: Collection, name: string): IppAttribute | undefined {
  return c.find((a) => a.name === name);
}
