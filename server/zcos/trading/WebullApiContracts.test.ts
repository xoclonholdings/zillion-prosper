import { randomUUID } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TradingIntegrationsStore } from "./TradingIntegrationsStore";
import {
  cancelWebullOrder,
  getWebullOrder,
  listWebullAccounts,
  placeWebullPaperOrder,
  testWebullConnection,
} from "./WebullBridge";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function connectedUser(environment: "sandbox" | "production" = "sandbox") {
  const userId = `test-webull-contract-${randomUUID()}`;
  await TradingIntegrationsStore.connect({
    userId,
    provider: "webull",
    fields: { appKey: "test-key", environment, accountId: "ACC1" },
    secrets: { appSecret: "test-secret" },
  });
  return userId;
}

const CLIENT_ID = `zarw_${"a".repeat(27)}`;

describe("Webull current API contracts", () => {
  beforeEach(() => {
    process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY = "test-webull-encryption-key-with-at-least-32-characters";
  });

  afterEach(() => {
    delete process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY;
    vi.unstubAllGlobals();
  });

  it("places a v3 NORMAL order and requires an exact acknowledgment", async () => {
    const userId = await connectedUser();
    const fetchMock = vi.fn(async (_input: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return jsonResponse({ client_order_id: body.new_orders[0].client_order_id, order_id: "broker-1" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await placeWebullPaperOrder(userId, {
      symbol: "AAPL",
      side: "BUY",
      quantity: 1,
      orderType: "LIMIT",
      limitPrice: 100,
      clientOrderId: CLIENT_ID,
    });
    expect(result).toMatchObject({ ok: true, outcome: "accepted", orderId: "broker-1", clientOrderId: CLIENT_ID });
    const url = String(fetchMock.mock.calls[0][0]);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(init.body));
    expect(url).toBe("https://api.sandbox.webull.com/trading/orders/place");
    expect(body).toEqual({ account_id: "ACC1", new_orders: [expect.objectContaining({
      client_order_id: CLIENT_ID,
      combo_type: "NORMAL",
      order_type: "LIMIT",
      limit_price: "100",
    })] });
    expect(init.headers).toMatchObject({ "x-version": "v3", category: "US_STOCK" });
  });

  it("marks HTTP success without an exact acknowledgment unknown", async () => {
    const userId = await connectedUser();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ order_id: "unrelated-order" })));
    const result = await placeWebullPaperOrder(userId, {
      symbol: "AAPL",
      side: "BUY",
      quantity: 1,
      orderType: "LIMIT",
      limitPrice: 100,
      clientOrderId: CLIENT_ID,
    });
    expect(result).toMatchObject({ ok: false, outcome: "unknown", clientOrderId: CLIENT_ID });
    expect(result.orderId).toBeUndefined();
  });

  it("pins a sandbox account test away from production and requires the exact account", async () => {
    const userId = await connectedUser("production");
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ account_id: "ACC1", account_type: "CASH" }] }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testWebullConnection(userId, { expectedMode: "sandbox", expectedAccountId: "ACC1" });
    expect(result).toMatchObject({ ok: true, selectedAccountId: "ACC1", endpoint: "api.sandbox.webull.com" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.sandbox.webull.com/trading/accounts/list");
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("api.webull.com");
  });

  it("fails pinned preflight when the broker does not return the requested account", async () => {
    const userId = await connectedUser();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: [{ account_id: "OTHER", account_type: "CASH" }] })));
    const result = await testWebullConnection(userId, { expectedMode: "sandbox", expectedAccountId: "ACC1" });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/pinned account/i);
  });

  it("does not turn cached account configuration into connectivity evidence", async () => {
    const userId = await connectedUser();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "Unauthorized" }, 401)));
    const result = await listWebullAccounts(userId);
    expect(result.connected).toBe(false);
    expect(result.accounts).toEqual([]);
  });

  it("refuses a production endpoint mislabeled as sandbox", async () => {
    const userId = `test-webull-mislabeled-${randomUUID()}`;
    await TradingIntegrationsStore.connect({
      userId,
      provider: "webull",
      fields: {
        appKey: "test-key",
        environment: "sandbox",
        endpoint: "api.webull.com",
        accountId: "ACC1",
      },
      secrets: { appSecret: "test-secret" },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await placeWebullPaperOrder(userId, {
      symbol: "AAPL",
      side: "BUY",
      quantity: 1,
      orderType: "LIMIT",
      limitPrice: 100,
      clientOrderId: CLIENT_ID,
    });
    expect(result).toMatchObject({ ok: false, outcome: "rejected" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels by exact client ID and retrieves current order detail", async () => {
    const userId = await connectedUser();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ client_order_id: CLIENT_ID, order_id: "broker-1" }))
      .mockResolvedValueOnce(jsonResponse({
        client_order_id: CLIENT_ID,
        orders: [{ client_order_id: CLIENT_ID, order_id: "broker-1", status: "CANCELLED" }],
      }));
    vi.stubGlobal("fetch", fetchMock);

    const cancelled = await cancelWebullOrder(userId, CLIENT_ID, "sandbox", "ACC1");
    expect(cancelled).toMatchObject({ ok: true, outcome: "accepted", orderId: "broker-1" });
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.sandbox.webull.com/trading/orders/cancel");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ account_id: "ACC1", client_order_id: CLIENT_ID });

    const detail = await getWebullOrder(userId, CLIENT_ID, "sandbox", "ACC1");
    expect(detail.order).toMatchObject({ client_order_id: CLIENT_ID, status: "CANCELLED" });
    expect(String(fetchMock.mock.calls[1][0])).toContain("/trading/orders/get?");
    expect(String(fetchMock.mock.calls[1][0])).toContain("client_order_id=" + CLIENT_ID);
  });
});
