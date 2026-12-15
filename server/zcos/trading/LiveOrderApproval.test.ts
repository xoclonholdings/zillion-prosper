import { randomUUID } from "crypto";
import { describe, expect, it } from "vitest";

import {
  consumeLiveOrderApproval,
  createLiveOrderApproval,
} from "./LiveOrderApproval";

const NOW = Date.parse("2026-01-15T15:00:00.000Z");

function order() {
  return {
    accountId: "ACC-1",
    symbol: "AAPL",
    direction: "long",
    entry: 100,
    stop: 98,
    target: 106,
    size: 10,
    riskAmount: 20,
    orderType: "LIMIT",
  };
}

describe("Live exact-order approvals", () => {
  it("accepts the unchanged order once and rejects replay", async () => {
    const userId = `approval-${randomUUID()}`;
    const { approvalToken } = await createLiveOrderApproval(userId, "webull", order(), NOW);
    const first = await consumeLiveOrderApproval(userId, "webull", approvalToken, order(), NOW + 1);
    const replay = await consumeLiveOrderApproval(userId, "webull", approvalToken, order(), NOW + 2);
    expect(first.approved).toBe(true);
    expect(replay.approved).toBe(false);
    if (!replay.approved) expect(replay.error).toMatch(/invalid|already been used/i);
  });

  it("rejects any change to the approved order", async () => {
    const userId = `approval-${randomUUID()}`;
    const { approvalToken } = await createLiveOrderApproval(userId, "webull", order(), NOW);
    const changed = { ...order(), size: 11 };
    const result = await consumeLiveOrderApproval(userId, "webull", approvalToken, changed, NOW + 1);
    expect(result.approved).toBe(false);
    if (!result.approved) expect(result.error).toMatch(/changed after approval/i);
  });

  it("rejects expired approvals", async () => {
    const userId = `approval-${randomUUID()}`;
    const { approvalToken } = await createLiveOrderApproval(userId, "webull", order(), NOW, 10);
    const result = await consumeLiveOrderApproval(userId, "webull", approvalToken, order(), NOW + 11);
    expect(result.approved).toBe(false);
    if (!result.approved) expect(result.error).toMatch(/expired/i);
  });

  it("does not allow another owner or provider to consume an approval", async () => {
    const userId = `approval-${randomUUID()}`;
    const { approvalToken } = await createLiveOrderApproval(userId, "webull", order(), NOW);
    const wrongProvider = await consumeLiveOrderApproval(userId, "tradovate", approvalToken, order(), NOW + 1);
    expect(wrongProvider.approved).toBe(false);

    const second = await createLiveOrderApproval(userId, "webull", order(), NOW);
    const wrongOwner = await consumeLiveOrderApproval(`other-${randomUUID()}`, "webull", second.approvalToken, order(), NOW + 1);
    expect(wrongOwner.approved).toBe(false);
  });

  it("allows only one winner when the same approval is consumed concurrently", async () => {
    const userId = `approval-${randomUUID()}`;
    const { approvalToken } = await createLiveOrderApproval(userId, "webull", order(), NOW);
    const results = await Promise.all([
      consumeLiveOrderApproval(userId, "webull", approvalToken, order(), NOW + 1),
      consumeLiveOrderApproval(userId, "webull", approvalToken, order(), NOW + 1),
    ]);
    expect(results.filter((result) => result.approved)).toHaveLength(1);
  });
});
