// Optional own TLS (spec 2.6 TAGWERK_TLS_CERT/KEY, 7.2): certificate, key and its SHA-256 fingerprint for node pinning.
import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";

export interface TlsInfo {
  cert: Buffer;
  key: Buffer;
  /** `sha256:AB:CD:…` of the leaf certificate (DER) */
  fingerprint: string;
  /** self-signed → the pairing command carries --fingerprint (spec 7.2) */
  selfSigned: boolean;
}

export function loadTls(certPath?: string, keyPath?: string): TlsInfo | null {
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) throw new Error("TAGWERK_TLS_CERT and TAGWERK_TLS_KEY must be set together");
  const cert = readFileSync(certPath);
  const key = readFileSync(keyPath);
  const x = new X509Certificate(cert);
  return { cert, key, fingerprint: `sha256:${x.fingerprint256}`, selfSigned: x.issuer === x.subject };
}
