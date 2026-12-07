// Contract hash (spec 3.7) and canonical JSON (also used for idempotency fingerprints, spec 5.6).
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { FieldDef } from "./types.ts";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const keys = Object.keys(value as object)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return bytesToHex(sha256(typeof input === "string" ? new TextEncoder().encode(input) : input));
}

/** SHA-256 over the canonical list (key, type, required, options) of all fields, sorted by key. */
export function contractHash(fields: FieldDef[]): string {
  const list = [...fields]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((f) => {
      const sig: unknown[] = [f.key, f.type, f.required, f.options ? f.options.map((o) => o.value) : null];
      // lists (D-171) also carry their element contract; other fields keep their pre-list hash
      if (f.type === "list") sig.push(contractHash(f.itemFields ?? []));
      return sig;
    });
  return sha256Hex(canonicalJson(list));
}

export interface ContractChange {
  changed: boolean;
  added: string[];
  removed: string[];
  typeChanged: string[];
  newlyRequired: string[];
  /** breaking = new required field, removed field or type change (TPL-03) */
  breaking: boolean;
}

export function diffContract(before: FieldDef[], after: FieldDef[]): ContractChange {
  const b = new Map(before.map((f) => [f.key, f]));
  const a = new Map(after.map((f) => [f.key, f]));
  const added = [...a.keys()].filter((k) => !b.has(k));
  const removed = [...b.keys()].filter((k) => !a.has(k));
  const typeChanged = [...a.keys()].filter((k) => {
    const x = b.get(k);
    const y = a.get(k)!;
    if (!x) return false;
    if (x.type !== y.type) return true;
    // a list whose elements changed incompatibly counts like a type change
    return y.type === "list" && diffContract(x.itemFields ?? [], y.itemFields ?? []).breaking;
  });
  const newlyRequired = [...a.values()].filter((f) => f.required && (!b.has(f.key) || !b.get(f.key)!.required)).map((f) => f.key);
  return {
    changed: contractHash(before) !== contractHash(after),
    added,
    removed,
    typeChanged,
    newlyRequired,
    breaking: removed.length > 0 || typeChanged.length > 0 || newlyRequired.length > 0,
  };
}

/** Field contract as JSON Schema (draft 2020-12) of the `data` object (spec 6.3 `GET /templates/{id}/fields?format=jsonschema`).
 * Mirrors `validateData`: text accepts numbers, numbers accept numeric strings. */
export function fieldsJsonSchema(fields: FieldDef[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const f of [...fields].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
    const base: Record<string, unknown> = { title: f.label };
    if (f.help) base.description = f.help;
    if (f.default !== undefined) base.default = f.default;
    if (f.sample !== undefined) base.examples = [f.sample];
    let s: Record<string, unknown>;
    switch (f.type) {
      case "text":
      case "multiline":
      case "url": {
        const str: Record<string, unknown> = { type: "string" };
        if (f.minLength !== undefined) str.minLength = f.minLength;
        if (f.maxLength !== undefined) str.maxLength = f.maxLength;
        if (f.pattern) str.pattern = `^(?:${f.pattern})$`;
        if (f.type === "url") str.format = "uri";
        s = { anyOf: [str, { type: "number" }] };
        break;
      }
      case "number":
      case "integer": {
        const num: Record<string, unknown> = { type: f.type };
        if (f.min !== undefined) num.minimum = f.min;
        if (f.max !== undefined) num.maximum = f.max;
        s = { anyOf: [num, { type: "string", pattern: "^-?\d+([.,]\d+)?$" }] };
        break;
      }
      case "boolean":
        s = { type: "boolean" };
        break;
      case "date":
        s = { type: "string", format: "date" };
        break;
      case "datetime":
        s = { type: "string", format: "date-time" };
        break;
      case "enum":
        s = { type: "string", enum: (f.options ?? []).map((o) => o.value) };
        break;
      case "image":
        s = {
          anyOf: [
            { type: "object", properties: { assetId: { type: "string" } }, required: ["assetId"] },
            { type: "string", pattern: "^(data:image/(png|jpeg|webp);base64,|https://)" },
          ],
        };
        break;
      case "rows":
        s = { type: "array", items: { type: "array", items: { type: "string" } } };
        break;
      case "list": {
        const { $schema: _s, ...item } = fieldsJsonSchema(f.itemFields ?? []);
        s = { type: "array", items: item };
        if (f.min !== undefined) s.minItems = f.min;
        if (f.max !== undefined) s.maxItems = f.max;
        break;
      }
      default:
        s = {};
    }
    properties[f.key] = { ...base, ...s };
    if (f.required) required.push(f.key);
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: true,
  };
}
