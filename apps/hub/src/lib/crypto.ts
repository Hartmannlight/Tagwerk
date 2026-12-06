import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** base62 encoding of n random bytes (spec 12.3). */
export function randomBase62(bytes: number): string {
  const buf = randomBytes(bytes);
  let n = BigInt("0x" + buf.toString("hex"));
  let out = "";
  while (n > 0n) {
    out = B62[Number(n % 62n)] + out;
    n /= 62n;
  }
  const len = Math.ceil((bytes * 8) / Math.log2(62));
  return out.padStart(len, "0");
}
export const sha256 = (s: string | Buffer | Uint8Array) => createHash("sha256").update(s).digest("hex");
export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
export const newSessionToken = () => randomBytes(32).toString("base64url");
export const newApiKeyToken = () => `tw_${randomBase62(32)}`;
export const newNodeCredential = () => `twn_${randomBase62(32)}`;
export const newPairingToken = () => `twp_${randomBase62(24)}`;
