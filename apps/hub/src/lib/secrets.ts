// Encryption of stored secrets (spec 12: webhook secrets with AES-256-GCM and `/data/secrets/master.key`).
// The master key is 32 random bytes, created on first use with mode 0600.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class SecretBox {
  private key: Buffer;
  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error("master.key muss 32 Byte lang sein");
    this.key = key;
  }

  /** Loads `<dataDir>/secrets/master.key`, creating it when missing. */
  static fromDataDir(dataDir: string): SecretBox {
    const dir = join(dataDir, "secrets");
    const file = join(dir, "master.key");
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
    }
    try {
      chmodSync(file, 0o600);
    } catch {
      /* not supported on every filesystem */
    }
    return new SecretBox(readFileSync(file));
  }

  /** → "v1.<iv>.<tag>.<ciphertext>" (base64url) */
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
  }

  decrypt(sealed: string): string {
    const [v, iv, tag, ct] = sealed.split(".");
    if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("unbekanntes Secret-Format");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
  }
}
