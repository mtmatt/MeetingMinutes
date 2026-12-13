import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { config } from "../config";

const V2_PREFIX = "v2";
const V1_PREFIX = "v1";

function deriveKeyV2(): Buffer {
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(config.secretKey, "utf8"), Buffer.alloc(0), Buffer.from("mm:secret:v2", "utf8"), 32),
  );
}

function deriveKeyV1(): Buffer {
  return createHash("sha256").update(`mm:secret:v1:${config.secretKey}`).digest();
}

/** Whether an encrypted secret string uses the legacy v1 format (without AAD / HKDF). */
export function isLegacySecretFormat(encoded: string): boolean {
  return encoded.startsWith(`${V1_PREFIX}:`);
}

/**
 * Encrypt a user-supplied secret (e.g. a Todoist personal API token) using AES-256-GCM
 * with a server-side key (`SECRET_KEY` / `data/secret.key`) and optional Associated Data (AAD).
 */
export function encryptSecret(plaintext: string, aad?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKeyV2(), iv);
  if (aad !== undefined) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${V2_PREFIX}:${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

/**
 * Decrypt a value produced by `encryptSecret` (`v2:` with HKDF + AAD or legacy `v1:`).
 * Throws if tampered, AAD-mismatched, or malformed.
 */
export function decryptSecret(encoded: string, aad?: string): string {
  const parts = encoded.split(":");
  const version = parts[0];
  if (parts.length !== 4 || (version !== V2_PREFIX && version !== V1_PREFIX)) {
    throw new Error("Invalid encrypted secret format.");
  }
  const iv = Buffer.from(parts[1]!, "base64url");
  const tag = Buffer.from(parts[2]!, "base64url");
  const ciphertext = Buffer.from(parts[3]!, "base64url");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted secret metadata.");
  }
  if (version === V2_PREFIX) {
    const decipher = createDecipheriv("aes-256-gcm", deriveKeyV2(), iv);
    if (aad !== undefined) {
      decipher.setAAD(Buffer.from(aad, "utf8"));
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }
  const decipher = createDecipheriv("aes-256-gcm", deriveKeyV1(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
