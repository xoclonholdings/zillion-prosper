import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { decryptSecret, encryptSecret, isEncryptedSecret } from "./SecretEncryption";

describe("credential encryption", () => {
  beforeEach(() => {
    process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY = "test-credential-root-key-with-at-least-32-characters";
  });

  afterEach(() => {
    delete process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY;
  });

  it("uses randomized authenticated ciphertext and round-trips the original value", () => {
    const first = encryptSecret("broker-secret", "integrations/owner/webull/appSecret");
    const second = encryptSecret("broker-secret", "integrations/owner/webull/appSecret");
    expect(isEncryptedSecret(first)).toBe(true);
    expect(first).not.toBe(second);
    expect(first).not.toContain("broker-secret");
    expect(decryptSecret(first, "integrations/owner/webull/appSecret")).toBe("broker-secret");
  });

  it("refuses ciphertext moved to another credential context", () => {
    const encrypted = encryptSecret("broker-secret", "integrations/owner/webull/appSecret");
    expect(() => decryptSecret(encrypted, "integrations/owner/tradovate/appSecret")).toThrow(/decrypted/i);
  });

  it("fails closed when no key is configured for a new secret", () => {
    delete process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY;
    expect(() => encryptSecret("broker-secret", "test")).toThrow(/ENCRYPTION_KEY/);
  });

  it("reads an unprefixed legacy value so startup can migrate it", () => {
    expect(decryptSecret("legacy-plaintext", "test")).toBe("legacy-plaintext");
  });
});
