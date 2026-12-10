import "server-only";

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM encryption for BYOK API keys (SPEC §5).
 *
 * Master key comes from `AI_KEY_ENCRYPTION_KEY` and is accepted as either
 *   - 64-char hex (32 bytes), or
 *   - base64 encoding of 32 bytes.
 * The plaintext key never touches the DB; only ciphertext + iv are stored.
 */

export interface EncryptedApiKey {
  ciphertext: string; // base64 (ciphertext || auth-tag)
  iv: string; // base64 (12 bytes)
}

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const ENV_VAR = "AI_KEY_ENCRYPTION_KEY";

/**
 * Parse a master key value (hex or base64, 32 bytes).
 * Exported for dependency injection / tests; normal callers should omit
 * the override and let the env var be read.
 */
export function parseMasterKey(value: string | Buffer): Buffer {
  if (Buffer.isBuffer(value)) {
    if (value.length !== KEY_BYTES) {
      throw new Error(
        `Invalid AI key encryption key: expected ${KEY_BYTES} bytes, got ${value.length} bytes. ` +
          `Clave de cifrado BYOK inválida: se esperaban ${KEY_BYTES} bytes y llegaron ${value.length}.`
      );
    }
    return Buffer.from(value);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw missingKeyError();
  }

  // 64-char hex form.
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }

  // Base64 form (allow base64url alphabet too).
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const decoded = Buffer.from(normalized, "base64");
  // Reject junk that Buffer.from silently tolerates: re-encode and compare
  // (ignoring padding differences).
  const stripPadding = (s: string) => s.replace(/=+$/, "");
  if (
    decoded.length === KEY_BYTES &&
    stripPadding(decoded.toString("base64")) === stripPadding(normalized)
  ) {
    return decoded;
  }

  throw new Error(
    `Invalid AI_KEY_ENCRYPTION_KEY: expected a 32-byte key encoded as 64-char hex or base64 ` +
      `(${Buffer.alloc(KEY_BYTES).toString("base64").length} base64 chars). ` +
      `AI_KEY_ENCRYPTION_KEY inválida: se espera una clave de 32 bytes en hex de 64 caracteres o en base64.`
  );
}

function missingKeyError(): Error {
  return new Error(
    `AI_KEY_ENCRYPTION_KEY is not configured: BYOK keys cannot be encrypted/decrypted without it. ` +
      `Set a 32-byte master key (64-char hex or base64) in the server environment. ` +
      `AI_KEY_ENCRYPTION_KEY no está configurada: sin ella no se pueden cifrar/descifrar las keys BYOK.`
  );
}

function resolveMasterKey(override?: string | Buffer): Buffer {
  if (override !== undefined) return parseMasterKey(override);
  const fromEnv = process.env[ENV_VAR];
  if (fromEnv === undefined || fromEnv.trim() === "") throw missingKeyError();
  return parseMasterKey(fromEnv);
}

export function encryptApiKey(
  plain: string,
  masterKey?: string | Buffer
): EncryptedApiKey {
  if (typeof plain !== "string" || plain.length === 0) {
    throw new Error("encryptApiKey: plain API key must be a non-empty string.");
  }
  const key = resolveMasterKey(masterKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plain, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: Buffer.concat([encrypted, authTag]).toString("base64"),
    iv: iv.toString("base64"),
  };
}

export function decryptApiKey(
  encrypted: EncryptedApiKey,
  masterKey?: string | Buffer
): string;
export function decryptApiKey(
  ciphertext: string,
  iv: string,
  masterKey?: string | Buffer
): string;
export function decryptApiKey(
  ciphertextOrEncrypted: string | EncryptedApiKey,
  ivOrMasterKey?: string | Buffer,
  maybeMasterKey?: string | Buffer
): string {
  let ciphertext: string;
  let iv: string;
  let masterKey: string | Buffer | undefined;

  if (typeof ciphertextOrEncrypted === "object") {
    ciphertext = ciphertextOrEncrypted.ciphertext;
    iv = ciphertextOrEncrypted.iv;
    masterKey = typeof ivOrMasterKey === "string" || Buffer.isBuffer(ivOrMasterKey)
      ? (ivOrMasterKey as string | Buffer)
      : undefined;
  } else {
    ciphertext = ciphertextOrEncrypted;
    iv = ivOrMasterKey as string;
    masterKey = maybeMasterKey;
  }

  if (!ciphertext || !iv) {
    throw new Error("decryptApiKey: ciphertext and iv are required.");
  }

  const key = resolveMasterKey(masterKey);
  const ivBuffer = Buffer.from(iv, "base64");
  const data = Buffer.from(ciphertext, "base64");
  if (data.length <= 16) {
    throw new Error(
      "decryptApiKey: ciphertext is too short or corrupt (missing auth tag)."
    );
  }
  const authTag = data.subarray(data.length - 16);
  const encrypted = data.subarray(0, data.length - 16);

  const decipher = createDecipheriv(ALGORITHM, key, ivBuffer);
  decipher.setAuthTag(authTag);
  try {
    return Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error(
      "decryptApiKey: decryption failed (wrong AI_KEY_ENCRYPTION_KEY or corrupt ciphertext/iv)."
    );
  }
}
