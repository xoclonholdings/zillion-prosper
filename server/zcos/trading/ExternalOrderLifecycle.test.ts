import { randomUUID } from "crypto";
import { describe, expect, it, vi } from "vitest";

import {
  executeExternalOrder,
  ensureExternalOrderTrade,
  ExternalOrderConflictError,
  getExternalOrderIntent,
  linkExternalOrderTrade,
  listExternalOrderIntents,
  normalizeBrokerOrderStatus,
  reconcileExternalOrderIntents,
} from "./ExternalOrderLifecycle";

function input(provider: "webull" | "tradovate" = "webull") {
  const userId = `test-lifecycle-${randomUUID()}`;
  return {
    userId,
    provider,
    environment: provider === "webull" ? "sandbox" as const : "demo" as const,
    accountId: "ACCOUNT-1",
    intentId: randomUUID(),
    request: {
      symbol: "AAPL",
      side: "BUY",
      quantity: 2,
      limitPrice: 100,
    },
  };
}

describe("ExternalOrderLifecycle", () => {
  it("submits once and replays the accepted result without another broker call", async () => {
    const order = input();
    const submit = vi.fn(async (clientOrderId: string) => ({
      outcome: "accepted" as const,
      brokerOrderId: "broker-1",
      message: `Accepted ${clientOrderId}`,
    }));

    const first = await executeExternalOrder(order, submit);
    const replay = await executeExternalOrder(order, submit);

    expect(first.replayed).toBe(false);
    expect(first.intent.status).toBe("submitted");
    expect(first.intent.clientOrderId).toMatch(/^zarw_[a-f0-9]{27}$/);
    expect(first.intent.clientOrderId).toHaveLength(32);
    expect(replay.replayed).toBe(true);
    expect(replay.intent.brokerOrderId).toBe("broker-1");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("rejects reuse of the same intent for changed order instructions", async () => {
    const order = input();
    const submit = vi.fn(async () => ({ outcome: "accepted" as const, brokerOrderId: "broker-1", message: "Accepted" }));
    await executeExternalOrder(order, submit);

    await expect(executeExternalOrder({
      ...order,
      request: { ...order.request, quantity: 3 },
    }, submit)).rejects.toBeInstanceOf(ExternalOrderConflictError);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("fails closed after an unknown outcome and never blindly retries it", async () => {
    const order = input();
    const submit = vi.fn(async () => ({
      outcome: "unknown" as const,
      message: "Timeout after submission; outcome unknown.",
    }));

    const first = await executeExternalOrder(order, submit);
    const retry = await executeExternalOrder(order, submit);

    expect(first.intent.status).toBe("unknown");
    expect(retry.intent.status).toBe("unknown");
    expect(retry.replayed).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("allows only one submission when concurrent requests use the same intent", async () => {
    const order = input("tradovate");
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const submit = vi.fn(async () => {
      await gate;
      return { outcome: "accepted" as const, brokerOrderId: "42", message: "Accepted" };
    });

    const first = executeExternalOrder(order, submit);
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    const concurrent = await executeExternalOrder(order, submit);
    expect(concurrent.replayed).toBe(true);
    expect(concurrent.intent.status).toBe("submitting");

    release?.();
    const completed = await first;
    expect(completed.intent.status).toBe("submitted");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("caches definitive rejection without resubmitting", async () => {
    const order = input();
    const submit = vi.fn(async () => ({ outcome: "rejected" as const, message: "Rejected by governance." }));
    const first = await executeExternalOrder(order, submit);
    const replay = await executeExternalOrder(order, submit);

    expect(first.intent.status).toBe("rejected");
    expect(replay.intent.status).toBe("rejected");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("isolates stored intents by owner and provider", async () => {
    const order = input();
    await executeExternalOrder(order, async () => ({ outcome: "accepted" as const, message: "Accepted" }));

    expect(await getExternalOrderIntent(order.userId, "webull", order.intentId)).not.toBeNull();
    expect(await getExternalOrderIntent(`other-${randomUUID()}`, "webull", order.intentId)).toBeNull();
    expect(await listExternalOrderIntents(order.userId, "tradovate")).toHaveLength(0);
    expect(await listExternalOrderIntents(order.userId, "webull")).toHaveLength(1);
  });

  it("reconciles exact client IDs through partial and complete fills", async () => {
    const order = input();
    const executed = await executeExternalOrder(order, async () => ({
      outcome: "unknown" as const,
      message: "Timeout",
    }));
    const clientOrderId = executed.intent.clientOrderId;

    const partial = await reconcileExternalOrderIntents(order.userId, "webull", [{
      order_id: "broker-99",
      client_order_id: clientOrderId,
      status: "PartiallyFilled",
    }]);
    expect(partial.items[0]).toMatchObject({
      intentId: order.intentId,
      matched: true,
      previousStatus: "unknown",
      status: "partially_filled",
      brokerOrderId: "broker-99",
    });

    const filled = await reconcileExternalOrderIntents(order.userId, "webull", [{
      order_id: "broker-99",
      ordStatus: "Filled",
    }]);
    expect(filled.items[0]?.status).toBe("filled");
    expect(filled.attentionRequired).toBe(0);
  });

  it("does not clear an ambiguous order using fuzzy symbol or quantity similarity", async () => {
    const order = input();
    await executeExternalOrder(order, async () => ({ outcome: "unknown" as const, message: "Timeout" }));

    const report = await reconcileExternalOrderIntents(order.userId, "webull", [{
      symbol: "AAPL",
      quantity: "2",
      status: "Filled",
    }]);
    expect(report.items[0]).toMatchObject({
      matched: false,
      status: "unknown",
      issue: "broker_order_not_found",
    });
    expect(report.attentionRequired).toBe(1);
  });

  it("keeps the prior state when a broker status is unrecognized", async () => {
    const order = input();
    const executed = await executeExternalOrder(order, async () => ({
      outcome: "accepted" as const,
      brokerOrderId: "broker-unknown-status",
      message: "Accepted",
    }));

    const report = await reconcileExternalOrderIntents(order.userId, "webull", [{
      order_id: "broker-unknown-status",
      client_order_id: executed.intent.clientOrderId,
      status: "MysteryState",
    }]);
    expect(report.items[0]).toMatchObject({
      status: "submitted",
      issue: "unrecognized_broker_status",
    });
  });

  it("normalizes common Webull and Tradovate status spellings", () => {
    expect(normalizeBrokerOrderStatus("Working")).toBe("submitted");
    expect(normalizeBrokerOrderStatus("partially-filled")).toBe("partially_filled");
    expect(normalizeBrokerOrderStatus("Filled")).toBe("filled");
    expect(normalizeBrokerOrderStatus("Canceled")).toBe("cancelled");
    expect(normalizeBrokerOrderStatus("Rejected")).toBe("rejected");
    expect(normalizeBrokerOrderStatus("not-real")).toBeNull();
  });

  it("allows only one internal trade writer for concurrent accepted-order retries", async () => {
    const order = input();
    await executeExternalOrder(order, async () => ({ outcome: "accepted" as const, message: "Accepted" }));
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const createTrade = vi.fn(async () => {
      await gate;
      return { id: "trade-concurrent", externalOrderIntentId: order.intentId } as any;
    });

    const first = ensureExternalOrderTrade(order.userId, "webull", order.intentId, createTrade);
    await vi.waitFor(() => expect(createTrade).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const concurrent = await ensureExternalOrderTrade(order.userId, "webull", order.intentId, createTrade);
    expect(concurrent).toEqual({ trade: null, pending: true });
    release?.();
    const completed = await first;
    expect(completed.trade?.id).toBe("trade-concurrent");
    expect(createTrade).toHaveBeenCalledTimes(1);
  });

  it("does not link one intent to two different trades", async () => {
    const order = input();
    await executeExternalOrder(order, async () => ({ outcome: "accepted" as const, message: "Accepted" }));
    await linkExternalOrderTrade(order.userId, "webull", order.intentId, "trade-1");
    await expect(linkExternalOrderTrade(order.userId, "webull", order.intentId, "trade-2"))
      .rejects.toBeInstanceOf(ExternalOrderConflictError);
  });
});
