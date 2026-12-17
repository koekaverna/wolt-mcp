/**
 * Secrets at rest for the HTTP server: AES-256-GCM for Wolt sessions and client records, SHA-256 for
 * connector tokens / codes (only hashes are stored), and random token generation.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export class SecretBox {
  private constructor(private readonly key: Buffer) {}

  /**
   * Key from WOLT_MCP_KEY (base64 or hex, 32 bytes), else from a key file: `keyFile` (WOLT_MCP_KEY_FILE) when given,
   * otherwise `<dataDir>/secret.key`. A missing key file is created with owner-only permissions on first run — but an
   * explicit key file is never generated while `<dataDir>/secret.key` exists (that would orphan the stored sessions).
   * The key is never printed.
   */
  static load(dataDir: string, envKey: string | undefined, keyFile?: string): { box: SecretBox; source: "env" | "file" | "generated"; path?: string } {
    if (envKey) {
      const k = decodeKey(envKey);
      if (!k) throw new Error("WOLT_MCP_KEY must be 32 bytes, base64 or hex encoded");
      return { box: new SecretBox(k), source: "env" };
    }
    const defaultPath = join(dataDir, "secret.key");
    const path = keyFile ? resolve(keyFile) : defaultPath;
    if (existsSync(path)) {
      const k = decodeKey(readFileSync(path, "utf8").trim());
      if (!k) throw new Error(`${path} does not contain a valid 32-byte key`);
      return { box: new SecretBox(k), source: "file", path };
    }
    if (path !== defaultPath && existsSync(defaultPath))
      throw new Error(`key file ${path} not found, but ${defaultPath} exists; move that key there (or unset WOLT_MCP_KEY_FILE) instead of generating a new one`);
    mkdirSync(dirname(path), { recursive: true });
    const k = randomBytes(32);
    writeFileSync(path, k.toString("base64"), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return { box: new SecretBox(k), source: "generated", path };
  }

  static fromKey(key: Buffer): SecretBox {
    if (key.length !== 32) throw new Error("key must be 32 bytes");
    return new SecretBox(key);
  }

  /** "v1.<iv>.<tag>.<ciphertext>" (base64url); `aad` binds the ciphertext to its row (e.g. the user id). */
  seal(plain: string, aad: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad, "utf8"));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
  }

  open(sealed: string, aad: string): string {
    const [v, iv, tag, ct] = sealed.split(".");
    if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("unknown ciphertext format");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
  }
}

function decodeKey(s: string): Buffer | undefined {
  const t = s.trim();
  const hex = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : undefined;
  if (hex) return hex;
  try {
    const b = Buffer.from(t, "base64");
    return b.length === 32 ? b : undefined;
  } catch {
    return undefined;
  }
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Opaque random token with a readable prefix (e.g. "wmcp_at_"). 256 bits. */
export function newToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
