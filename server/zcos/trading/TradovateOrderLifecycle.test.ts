import { randomUUID } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelTradovateOrder,
  getTradovateOrder,
  migrateStoredTradovateCredentials,
  placeTradovateOrder,
  saveTradovateCredentials,
  tradovateConfigured,
} from "./TradovateBridge";
import { readTradingObject, writeTradingObject } from "./tradingPersistence";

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
  beforeEach(() => {
    process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY = "test-tradovate-encryption-key-with-at-least-32-characters";
  });

  afterEach(() => {
    delete process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY;
    vi.unstubAllGlobals();
  });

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


describe("Tradovate certification security and cleanup", () => {
  beforeEach(() => {
    process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY = "test-tradovate-encryption-key-with-at-least-32-characters";
  });

  afterEach(() => {
    delete process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY;
    vi.unstubAllGlobals();
  });

  it("encrypts sensitive credential fields at rest and decrypts only at the auth boundary", async () => {
    const userId = await configuredUser();
    const stored = await readTradingObject<Record<string, string>>("tradovate-credentials", userId);
    expect(stored?.password).toMatch(/^zsec1\./);
    expect(stored?.sec).toMatch(/^zsec1\./);
    expect(stored?.username).toMatch(/^zsec1\./);
    expect(stored?.password).not.toBe("test");

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "demo-token" }))
      .mockResolvedValueOnce(jsonResponse({ orderId: 42 }));
    vi.stubGlobal("fetch", fetchMock);
    await placeTradovateOrder(userId, {
      accountId: 7,
      accountSpec: "DEMO",
      action: "Buy",
      symbol: "ESZ6",
      orderQty: 1,
      orderType: "Market",
    }, "demo");
    const authBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(authBody).toMatchObject({ name: "test", password: "test", sec: "test-sec" });
  });

  it("migrates a legacy plaintext credential record without exposing it", async () => {
    const userId = `test-tradovate-migration-${randomUUID()}`;
    await writeTradingObject("tradovate-credentials", userId, {
      environment: "demo",
      username: "legacy-user",
      password: "legacy-password",
      appId: "legacy-app",
      appVersion: "1.0",
      cid: "legacy-cid",
      sec: "legacy-sec",
      deviceId: "legacy-device",
    });

    expect(await migrateStoredTradovateCredentials()).toBeGreaterThanOrEqual(1);
    const stored = await readTradingObject<Record<string, string>>("tradovate-credentials", userId);
    expect(stored?.password).toMatch(/^zsec1\./);
    expect(stored?.sec).toMatch(/^zsec1\./);
    expect(await tradovateConfigured(userId)).toEqual({ configured: true, environment: "demo" });
  });

  it("never reuses a demo token after the saved environment changes to live", async () => {
    const userId = await configuredUser();
    const fetchMock = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes("demo.tradovateapi.com") && url.includes("/auth/")) return jsonResponse({ accessToken: "demo-token" });
      if (url.includes("live.tradovateapi.com") && url.includes("/auth/")) return jsonResponse({ accessToken: "live-token" });
      return jsonResponse({ orderId: 42 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const order = {
      accountId: 7,
      accountSpec: "ACCOUNT",
      action: "Buy" as const,
      symbol: "ESZ6",
      orderQty: 1,
      orderType: "Market" as const,
    };

    await placeTradovateOrder(userId, order, "demo");
    await saveTradovateCredentials(userId, { environment: "live" });
    const refused = await placeTradovateOrder(userId, order, "demo");
    expect(refused).toMatchObject({ outcome: "rejected" });
    expect("error" in refused && refused.error).toMatch(/requires Tradovate demo/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await placeTradovateOrder(userId, order, "live");
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.filter((url) => url.includes("/auth/accessTokenRequest"))).toHaveLength(2);
    expect(urls[2]).toContain("live.tradovateapi.com");
    expect(fetchMock.mock.calls[3][1]?.headers).toMatchObject({ Authorization: "Bearer live-token" });
  });

  it("classifies an HTTP 200 timeout failure as unknown", async () => {
    const userId = await configuredUser();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "demo-token" }))
      .mockResolvedValueOnce(jsonResponse({ failureReason: "UnknownReason", failureText: "Request Timeout, error id: test" }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await placeTradovateOrder(userId, {
      accountId: 7,
      accountSpec: "DEMO",
      action: "Buy",
      symbol: "ESZ6",
      orderQty: 1,
      orderType: "Market",
    }, "demo");
    expect(result).toMatchObject({ outcome: "unknown" });
  });

  it("cancels by numeric order ID and separately reads exact terminal detail", async () => {
    const userId = await configuredUser();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "demo-token" }))
      .mockResolvedValueOnce(jsonResponse({ commandId: 99 }))
      .mockResolvedValueOnce(jsonResponse({ id: 42, accountId: 7, ordStatus: "Canceled" }));
    vi.stubGlobal("fetch", fetchMock);

    const cancelled = await cancelTradovateOrder(userId, 42, "demo");
    expect(cancelled).toEqual({ commandId: 99, outcome: "accepted" });
    expect(String(fetchMock.mock.calls[1][0])).toContain("/order/cancelorder");
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ orderId: 42 });

    const detail = await getTradovateOrder(userId, 42, "demo");
    expect(detail.connected).toBe(true);
    expect(detail.order).toMatchObject({ id: 42, ordStatus: "Canceled" });
    expect(String(fetchMock.mock.calls[2][0])).toContain("/order/item?id=42");
  });
});
