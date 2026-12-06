// Password policy (spec 12.2): ≥ 10 characters, not in the list of common passwords.
import { hash, verify } from "@node-rs/argon2";
import { COMMON_PASSWORDS } from "./common-passwords.ts";

export function checkPasswordPolicy(pw: string): string | null {
  if (pw.length < 10) return "Passwort muss mindestens 10 Zeichen lang sein";
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) return "Passwort ist zu verbreitet";
  return null;
}
// Argon2id, m = 19 MiB, t = 2, p = 1
export const hashPassword = (pw: string) =>
  hash(pw, { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 });
export const verifyPassword = (h: string, pw: string) => verify(h, pw).catch(() => false);
