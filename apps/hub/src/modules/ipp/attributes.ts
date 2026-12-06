// Printer and job attributes (spec 9.3–9.5).
import type { Capabilities } from "@tagwerk/protocol";
import type { JobState } from "../../db/schema.ts";
import type { JobRow } from "../jobs/service.ts";
import type { PrinterRow } from "../printers/service.ts";
import { A, Op, type Collection, type IppAttribute } from "./codec.ts";

export const OPERATIONS = [
  Op.printJob,
  Op.validateJob,
  Op.createJob,
  Op.sendDocument,
  Op.cancelJob,
  Op.getJobAttributes,
  Op.getJobs,
  Op.getPrinterAttributes,
  Op.cancelMyJobs,
  Op.closeJob,
  Op.identifyPrinter,
];

export const DOCUMENT_FORMATS = [
  "application/pdf",
  "image/pwg-raster",
  "image/urf",
  "image/jpeg",
  "image/png",
  "application/octet-stream",
];

export interface MediaEntry {
  name: string;
  widthMm: number;
  /** null = continuous (length range) */
  lengthMm: number | null;
}

/** spec 9.4: `om_<profil-slug>_<B>x<L>mm` (PWG 5101.1 self-describing name) */
export function mediaName(profileName: string, widthMm: number, lengthMm: number): string {
  const slug =
    profileName
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "label";
  return `om_${slug}_${num(widthMm)}x${num(lengthMm)}mm`;
}
function num(v: number) {
  return String(Math.round(v * 100) / 100);
}

/** Parses a PWG self-describing media name into millimetres (`…_50x30mm`, `…_2x1in`). */
export function parseMediaName(name: string): { widthMm: number; lengthMm: number } | null {
  const m = /_([\d.]+)x([\d.]+)(mm|in)$/.exec(name);
  if (!m) return null;
  const k = m[3] === "in" ? 25.4 : 1;
  return { widthMm: Number(m[1]) * k, lengthMm: Number(m[2]) * k };
}

const hundredths = (mm: number) => Math.round(mm * 100);

export function mediaCol(m: MediaEntry, withName = false): Collection {
  const size: IppAttribute[] =
    m.lengthMm === null
      ? [A.int("x-dimension", hundredths(m.widthMm)), A.range("y-dimension", 1000, 100000)]
      : [A.int("x-dimension", hundredths(m.widthMm)), A.int("y-dimension", hundredths(m.lengthMm))];
  return [
    A.col("media-size", size),
    ...(withName ? [A.kw("media-size-name", m.name)] : []),
    A.int("media-left-margin", 0),
    A.int("media-right-margin", 0),
    A.int("media-top-margin", 0),
    A.int("media-bottom-margin", 0),
    A.kw("media-source", "main"),
    A.kw("media-type", "labels"),
  ];
}

export interface PrinterContext {
  printer: PrinterRow;
  caps: Capabilities;
  /** loaded roll's media; null = none loaded */
  ready: MediaEntry | null;
  /** default media (ready, else head width × default length) */
  default: MediaEntry;
  /** ready + all profiles of the same width (spec 9.3) */
  supported: MediaEntry[];
  printerUri: string;
  secure: boolean;
  studioUrl: string;
  state: 3 | 4 | 5;
  reasons: string[];
  queued: number;
  upTime: number;
  make: string;
  model: string;
  authBasic: boolean;
  iconUri: string;
  roll: { label: string; remaining: number; initial: number } | null;
  configChanged: Date;
  stateChanged: Date;
}

export function printerAttributes(c: PrinterContext): IppAttribute[] {
  const p = c.printer;
  const dpi = c.caps.dpi;
  const res = { x: dpi, y: dpi, units: 3 as const };
  const names = [...new Set(c.supported.map((m) => m.name))];
  return [
    A.uri("printer-uri-supported", c.printerUri),
    A.kw("uri-security-supported", c.secure ? "tls" : "none"),
    A.kw("uri-authentication-supported", c.authBasic ? "basic" : "none"),
    A.name("printer-name", p.name),
    A.text("printer-info", `Tagwerk – ${c.model}`),
    A.text("printer-location", p.location ?? ""),
    A.text("printer-make-and-model", `${c.make} ${c.model} (Tagwerk)`),
    A.uri("printer-uuid", `urn:uuid:${p.ippUuid}`),
    A.uri("printer-more-info", c.studioUrl),
    A.uri("printer-supply-info-uri", c.studioUrl),
    A.enum("printer-state", c.state),
    A.kw("printer-state-reasons", c.reasons.length ? c.reasons : ["none"]),
    A.text("printer-state-message", c.reasons.length ? c.reasons.join(", ") : ""),
    A.bool("printer-is-accepting-jobs", p.enabled),
    A.int("queued-job-count", c.queued),
    A.int("printer-up-time", c.upTime),
    A.date("printer-current-time", new Date()),
    A.kw("ipp-versions-supported", ["1.1", "2.0"]),
    A.kw("ipp-features-supported", ["ipp-everywhere"]),
    A.enum("operations-supported", OPERATIONS),
    A.str(0x47, "charset-configured", "utf-8"),
    A.str(0x47, "charset-supported", "utf-8"),
    A.str(0x48, "natural-language-configured", "de"),
    A.str(0x48, "generated-natural-language-supported", ["de", "en"]),
    A.mime("document-format-supported", DOCUMENT_FORMATS),
    A.mime("document-format-default", "application/octet-stream"),
    A.bool("color-supported", false),
    A.kw("print-color-mode-supported", ["monochrome", "bi-level"]),
    A.kw("print-color-mode-default", "monochrome"),
    A.kw("output-mode-supported", ["monochrome"]),
    A.res("printer-resolution-supported", res),
    A.res("printer-resolution-default", res),
    A.res("pwg-raster-document-resolution-supported", res),
    A.kw("pwg-raster-document-type-supported", ["black_1", "sgray_8"]),
    A.kw("pwg-raster-document-sheet-back", "normal"),
    A.kw("urf-supported", ["V1.4", "CP1", "W8", `RS${dpi}`]),
    A.kw("media-supported", names),
    c.ready ? A.kw("media-ready", c.ready.name) : A.noValue("media-ready"),
    A.kw("media-default", c.default.name),
    c.ready ? A.col("media-col-ready", [mediaCol(c.ready, true)]) : A.noValue("media-col-ready"),
    A.col("media-col-default", mediaCol(c.default, true)),
    A.col("media-col-database", c.supported.map((m) => mediaCol(m, true))),
    A.col(
      "media-size-supported",
      c.supported.map((m) => mediaCol(m)[0]!.values[0]!.value as Collection),
    ),
    A.kw("media-col-supported", [
      "media-size",
      "media-size-name",
      "media-left-margin",
      "media-right-margin",
      "media-top-margin",
      "media-bottom-margin",
      "media-source",
      "media-type",
    ]),
    A.int("media-left-margin-supported", 0),
    A.int("media-right-margin-supported", 0),
    A.int("media-top-margin-supported", 0),
    A.int("media-bottom-margin-supported", 0),
    A.kw("media-source-supported", "main"),
    A.kw("media-type-supported", "labels"),
    A.kw("sides-supported", "one-sided"),
    A.kw("sides-default", "one-sided"),
    A.range("copies-supported", 1, 999),
    A.int("copies-default", 1),
    A.enum("orientation-requested-supported", [3, 4, 5, 6]),
    A.enum("orientation-requested-default", 3),
    A.kw("print-scaling-supported", ["auto", "fit", "fill", "none"]),
    A.kw("print-scaling-default", p.ippDefaultPolicy === "fill" ? "fill" : p.ippDefaultPolicy === "ignore" ? "none" : "fit"),
    A.enum("print-quality-supported", [3, 4, 5]),
    A.enum("print-quality-default", 4),
    A.kw("job-creation-attributes-supported", [
      "copies",
      "media",
      "media-col",
      "orientation-requested",
      "print-scaling",
      "print-quality",
      "print-color-mode",
    ]),
    A.kw("pdl-override-supported", "attempted"),
    A.kw("compression-supported", ["none", "deflate", "gzip"]),
    A.bool("multiple-document-jobs-supported", false),
    A.kw("which-jobs-supported", ["completed", "not-completed"]),
    A.range("job-impressions-supported", 1, 999),
    A.int("multiple-operation-time-out", 300),
    A.kw("multiple-operation-time-out-action", "abort-job"),
    A.kw("identify-actions-supported", "display"),
    A.kw("identify-actions-default", "display"),
    A.kw("printer-kind", "labels"),
    // IPP Everywhere (PWG 5100.14) required descriptions
    A.enum("finishings-supported", 3),
    A.enum("finishings-default", 3),
    A.kw("output-bin-supported", "face-up"),
    A.kw("output-bin-default", "face-up"),
    A.int("pages-per-minute", 30),
    A.bool("job-ids-supported", true),
    A.bool("preferred-attributes-supported", false),
    A.kw("overrides-supported", ["document-number", "pages"]),
    A.bool("page-ranges-supported", true),
    A.kw("print-content-optimize-supported", "auto"),
    A.kw("print-content-optimize-default", "auto"),
    A.kw("print-rendering-intent-supported", "auto"),
    A.kw("print-rendering-intent-default", "auto"),
    A.date("printer-config-change-date-time", c.configChanged),
    A.int("printer-config-change-time", Math.max(0, Math.floor((c.configChanged.getTime() - (Date.now() - c.upTime * 1000)) / 1000))),
    A.date("printer-state-change-date-time", c.stateChanged),
    A.int("printer-state-change-time", Math.max(0, Math.floor((c.stateChanged.getTime() - (Date.now() - c.upTime * 1000)) / 1000))),
    A.text("printer-device-id", `MFG:${c.make};MDL:${c.model};CMD:PDF,PWG,URF,JPEG,PNG;CLS:PRINTER;`),
    { name: "printer-geo-location", values: [{ tag: 0x12, value: null }] },
    A.kw("printer-get-attributes-supported", "document-format"),
    A.uri("printer-icons", c.iconUri),
    A.text("printer-organization", ""),
    A.text("printer-organizational-unit", ""),
    ...supply(c),
  ];
}

/** The loaded roll as a consumable (PWG 5100.13 printer-supply), level in labels. */
function supply(c: PrinterContext): IppAttribute[] {
  const roll = c.roll;
  const max = roll ? roll.initial : -2;
  const level = roll ? Math.max(0, roll.remaining) : -2;
  const v = `index=1;class=supplyThatIsConsumed;type=other;unit=other;maxcapacity=${max};level=${level};colorantname=unknown;`;
  return [
    { name: "printer-supply", values: [{ tag: 0x30, value: Buffer.from(v) }] },
    A.text("printer-supply-description", roll ? `Etiketten (${roll.label})` : "Etiketten"),
  ];
}

/** spec 9.3 requested-attributes groups */
const JOB_TEMPLATE = new Set([
  "copies-default",
  "copies-supported",
  "media-default",
  "media-supported",
  "media-ready",
  "media-col-default",
  "media-col-supported",
  "media-col-ready",
  "media-col-database",
  "orientation-requested-default",
  "orientation-requested-supported",
  "print-scaling-default",
  "print-scaling-supported",
  "print-quality-default",
  "print-quality-supported",
  "print-color-mode-default",
  "print-color-mode-supported",
  "printer-resolution-default",
  "printer-resolution-supported",
  "sides-default",
  "sides-supported",
  "job-creation-attributes-supported",
]);

export function filterAttributes(all: IppAttribute[], requested: string[] | undefined): IppAttribute[] {
  // media-col-database is large: only when named explicitly (PWG 5100.7)
  if (!requested?.length || requested.includes("all"))
    return all.filter((a) => a.name !== "media-col-database" || requested?.includes("media-col-database"));
  const want = new Set(requested);
  return all.filter(
    (a) =>
      want.has(a.name) ||
      (want.has("job-template") && JOB_TEMPLATE.has(a.name)) ||
      (want.has("printer-description") && !JOB_TEMPLATE.has(a.name) && a.name !== "media-col-database"),
  );
}

// ---------------------------------------------------------------------------------------------
// Jobs (spec 9.5)

export function jobState(s: JobState): { state: number; reason: string } {
  switch (s) {
    case "held":
      return { state: 4, reason: "job-hold-until-specified" };
    case "printing":
      return { state: 5, reason: "job-printing" };
    case "completed":
      return { state: 9, reason: "job-completed-successfully" };
    case "failed":
      return { state: 8, reason: "aborted-by-system" };
    case "unknown":
      return { state: 8, reason: "job-completed-with-errors" };
    case "canceled":
      return { state: 7, reason: "job-canceled-by-user" };
    default:
      return { state: 3, reason: "job-queued" };
  }
}

export function jobAttributes(
  ippJobId: number,
  j: JobRow | null,
  c: {
    printerUri: string;
    moreInfo: string;
    user: string;
    name: string;
    upTime: (iso: string | null) => number | null;
    /** creation time of a Create-Job without document yet */
    createdAt?: string;
  },
): IppAttribute[] {
  const st = j ? jobState(j.state) : { state: 3, reason: "job-incoming" };
  const msg = j?.holdReason ? `Angehalten: ${j.holdReason}` : (j?.errorMessage ?? "");
  const t = (iso: string | null | undefined) => {
    const v = iso ? c.upTime(iso) : null;
    return v === null ? A.noValue("x") : A.int("x", v);
  };
  const named = (n: string, a: IppAttribute): IppAttribute => ({ ...a, name: n });
  return [
    A.int("job-id", ippJobId),
    A.uri("job-uri", `${c.printerUri}/${ippJobId}`),
    A.uri("job-printer-uri", c.printerUri),
    A.name("job-name", c.name),
    A.name("job-originating-user-name", c.user),
    A.enum("job-state", st.state),
    A.kw("job-state-reasons", st.reason),
    A.text("job-state-message", msg),
    A.int("job-impressions-completed", j?.labelsDone ?? 0),
    A.int("job-media-sheets-completed", j?.labelsDone ?? 0),
    ...(j && j.state !== "queued" && j.state !== "rendering" ? [A.int("job-impressions", j.labelCount)] : []),
    named("time-at-creation", t(j?.createdAt ?? c.createdAt)),
    named("time-at-processing", t(j?.startedAt ?? j?.dispatchedAt)),
    named("time-at-completed", t(j?.finishedAt)),
    A.uri("job-more-info", c.moreInfo),
    A.int("job-printer-up-time", Math.max(1, c.upTime(new Date().toISOString()) ?? 1)),
  ];
}
