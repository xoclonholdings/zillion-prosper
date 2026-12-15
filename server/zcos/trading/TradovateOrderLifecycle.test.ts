import { randomUUID } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  placeTradovateOrder,
  saveTradovateCredentials,
} from "./TradovateBridge";

async function configuredUser() {
  const userId = `test-tradovate-lifecycle-${randomUUID()}`;
  await saveTradovateCredentials(userId, {
    environment: "demo",
    username: "test",
    password: "test",
    appId: "test-app",
    cid: "test-cid",
    sec: "test-sec",
  });
  return userId;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Tradovate order lifecycle adapter", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the stable client order ID as a reconciliation label", async () => {
    const userId = await configuredUser();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "test-token" }))
      .mockResolvedValueOnce(jsonResponse({ orderId: 42 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await placeTradovateOrder(userId, {
      accountId: 7,
      accountSpec: "DEMO",
      action: "Buy",
      symbol: "ESZ6",
      orderQty: 1,
      orderType: "Limit",
      price: 6000,
      clientOrderId: "zar_test-intent-123456",
    });

    expect(result).toEqual({ orderId: 42, outcome: "accepted" });
    const orderRequest = fetchMock.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(orderRequest.body))).toMatchObject({
      clOrdId: "zar_test-intent-123456",
      orderQty: 1,
    });
  });

  it("marks a transport failure after authentication as unknown", async () => {
    const userId = await configuredUser();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "test-token" }))
      .mockRejectedValueOnce(new Error("simulated timeout"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await placeTradovateOrder(userId, {
      accountId: 7,
      accountSpec: "DEMO",
      action: "Buy",
      symbol: "ESZ6",
      orderQty: 1,
      orderType: "Market",
      clientOrderId: "zar_test-intent-123456",
    });

    expect(result).toMatchObject({ outcome: "unknown" });
    expect("error" in result && result.error).toMatch(/timeout/i);
  });

  it("treats a definite broker rejection as rejected", async () => {
    const userId = await configuredUser();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "test-token" }))
      .mockResolvedValueOnce(jsonResponse({ failureReason: "InvalidOrder", failureText: "Rejected by test double" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await placeTradovateOrder(userId, {
      accountId: 7,
      accountSpec: "DEMO",
      action: "Buy",
      symbol: "ESZ6",
      orderQty: 1,
      orderType: "Market",
    });

    expect(result).toMatchObject({ outcome: "rejected" });
    expect("error" in result && result.error).toMatch(/InvalidOrder/);
  });
});
