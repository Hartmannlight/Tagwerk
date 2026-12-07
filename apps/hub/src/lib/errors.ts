// RFC 9457 problem details (spec 6.2).
import type { Diagnostic } from "@tagwerk/label-format";

export interface ProblemError {
  path: string;
  code: string;
  message: string;
}

export class AppError extends Error {
  status: number;
  code: string;
  errors?: ProblemError[];
  diagnostics?: Diagnostic[];
  headers?: Record<string, string>;
  /** problem extension members (e.g. `items` of a label set), merged into the body */
  extensions?: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    extra: {
      errors?: ProblemError[];
      diagnostics?: Diagnostic[];
      headers?: Record<string, string>;
      extensions?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.errors = extra.errors;
    this.diagnostics = extra.diagnostics;
    this.headers = extra.headers;
    this.extensions = extra.extensions;
  }
}

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

export const notFound = (what: string) => new AppError(404, "not_found", `${what} nicht gefunden`);
export const forbidden = (msg = "Keine Berechtigung") => new AppError(403, "forbidden", msg);
export const unauthorized = (msg = "Anmeldung erforderlich") => new AppError(401, "unauthorized", msg);
export const conflict = (code: string, msg: string) => new AppError(409, code, msg);
export const badRequest = (code: string, msg: string, errors?: ProblemError[]) =>
  new AppError(400, code, msg, { errors });

export function problemBody(e: AppError) {
  return {
    type: `https://tagwerk.dev/problems/${e.code}`,
    title: TITLES[e.status] ?? "Error",
    status: e.status,
    code: e.code,
    detail: e.message,
    ...(e.errors ? { errors: e.errors } : {}),
    ...(e.diagnostics ? { diagnostics: e.diagnostics } : {}),
    ...(e.extensions ?? {}),
  };
}
