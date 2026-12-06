export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
export const encodeCursor = (v: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(v)).toString("base64url");
export function decodeCursor<T>(c: string | undefined): T | null {
  if (!c) return null;
  try {
    return JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}
