import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  exchangeLaunchGrantForSession,
  issueOwnerGrant,
  resetConsumedLaunchGrantsForTests,
  verifyOwnerGrant,
} from "./localAuth";

const secret = "test-capability-secret-with-at-least-32-characters";

describe("ZCOS owner grants", () => {
  beforeEach(() => {
    process.env.ZILLION_CAPABILITY_SECRET = secret;
    resetConsumedLaunchGrantsForTests();
  });

  afterEach(() => {
    delete process.env.ZILLION_CAPABILITY_SECRET;
  });

  it("exchanges a short launch grant for a longer Zillion session", async () => {
    const launch = issueOwnerGrant("owner-123", "launch", 90);
    const exchange = await exchangeLaunchGrantForSession(launch);
    const session = verifyOwnerGrant(exchange.sessionToken, "session");

    expect(exchange.ownerUserId).toBe("owner-123");
    expect(session.sub).toBe("owner-123");
    expect(session.exp - session.iat).toBe(8 * 60 * 60);
  });

  it("rejects replay of a consumed launch grant", async () => {
    const launch = issueOwnerGrant("owner-123", "launch");
    await exchangeLaunchGrantForSession(launch);
    await expect(exchangeLaunchGrantForSession(launch)).rejects.toThrow(/already used/i);
  });

  it("allows only one concurrent exchange of the same launch grant", async () => {
    const launch = issueOwnerGrant("owner-123", "launch");
    const results = await Promise.allSettled([
      exchangeLaunchGrantForSession(launch),
      exchangeLaunchGrantForSession(launch),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("rejects forged grants and prohibited owners", () => {
    const launch = issueOwnerGrant("owner-123", "launch");
    expect(() => verifyOwnerGrant(`${launch.slice(0, -1)}x`)).toThrow(/signature/i);
    expect(() => issueOwnerGrant("user_001", "launch")).toThrow(/owner/i);
  });

  it("does not accept a session token as a launch grant", async () => {
    const session = issueOwnerGrant("owner-123", "session");
    await expect(exchangeLaunchGrantForSession(session)).rejects.toThrow(/invalid/i);
  });
});
