import { describe, expect, it } from "vitest";

import { redactRuntimeValue } from "./RuntimeLogger";

describe("runtime log redaction", () => {
  it("redacts credential-shaped keys and embedded bearer or query tokens", () => {
    const event = redactRuntimeValue({
      authorization: "Bearer secret",
      nested: { apiKey: "key", safe: "https://example.test/path?token=secret&ok=true" },
      message: "Bearer another-secret",
    }) as any;
    expect(event.authorization).toBe("<redacted>");
    expect(event.nested.apiKey).toBe("<redacted>");
    expect(event.nested.safe).not.toContain("token=secret");
    expect(event.message).toBe("Bearer <redacted>");
  });
});
