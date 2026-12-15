import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "crypto";

const PREFIX = "zsec1";
const KEY_INFO = "zillion-prosper/credential-encryption/v1";

function encryptionKey(): Buffer {
  const configured = process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY?.trim() || "";
  const developmentFallback =
    process.env.NODE_ENV !== "production" ? process.env.ZILLION_CAPABILITY_SECRET?.trim() || "" : "";
  const root = configured || developmentFallback;
  if (root.length < 32) {
    throw new Error(
      "ZILLION_CREDENTIAL_ENCRYPTION_KEY must contain at least 32 characters before credentials can be stored or read.",
    );
  }
  return Buffer.from(hkdfSync("sha256", root, "zillion-prosper-credential-root", KEY_INFO, 32));
}

export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(`${PREFIX}.`);
}

/** Encrypts one secret with AES-256-GCM and binds it to its storage location. */
export function encryptSecret(value: string, context: string): string {
  if (isEncryptedSecret(value)) return value;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [PREFIX, iv.toString("base64url"), tag.toString("base64url"), encrypted.toString("base64url")].join(".");
}

/**
 * Decrypts current ciphertext. Unprefixed values are accepted only for
 * compatibility with pre-encryption records and are migrated on startup/write.
 */
export function decryptSecret(value: string, context: string): string {
  if (!isEncryptedSecret(value)) return value;
  const [, ivText, tagText, encryptedText, extra] = value.split(".");
  if (!ivText || !tagText || !encryptedText || extra) throw new Error("Stored credential ciphertext is malformed.");
  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivText, "base64url"));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedText, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("Stored credential cannot be decrypted with the configured encryption key.");
  }
}
