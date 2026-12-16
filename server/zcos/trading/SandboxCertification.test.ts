import { randomUUID } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runSandboxCertification, type SandboxCertificationInput } from "./SandboxCertification";
import { saveTradovateCredentials } from "./TradovateBridge";
import { TradingIntegrationsStore } from "./TradingIntegrationsStore";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function webullUser(): Promise<string> {
  const userId = `test-webull-certification-${randomUUID()}`;
  await TradingIntegrationsStore.connect({
    userId,
    provider: "webull",
    fields: { appKey: "sandbox-app-key", environment: "sandbox", accountId: "ACC1" },
    secrets: { appSecret: "sandbox-app-secret" },
  });
  return userId;
}

async function tradovateUser(): Promise<string> {
  const userId = `test-tradovate-certification-${randomUUID()}`;
  await saveTradovateCredentials(userId, {
    environment: "demo",
    username: "demo-user",
    password: "demo-password",
    appId: "demo-app",
    cid: "demo-cid",
    sec: "demo-sec",
  });
  return userId;
}

function input(userId: string, provider: "webull" | "tradovate"): SandboxCertificationInput {
  return {
    userId,
    provider,
    accountId: provider === "webull" ? "ACC1" : "7",
    accountSpec: provider === "tradovate" ? "DEMO-7" : undefined,
    symbol: provider === "webull" ? "AAPL" : "ESZ6",
    limitPrice: 1,
    confirmSandboxOrder: true,
    timeoutMs: 20,
    pollIntervalMs: 1,
  };
}

describe("credential-gated sandbox certification", () => {
  beforeEach(() => {
    process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY = "test-certification-encryption-key-with-at-least-32-characters";
  });

  afterEach(() => {
    delete process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY;
    vi.unstubAllGlobals();
  });

  it("certifies Webull sandbox only after replay, exact reconciliation, cancel, and terminal detail", async () => {
    const userId = await webullUser();
    let clientOrderId = "";
    let placeCalls = 0;
    let cancelCalls = 0;
    let cancelled = false;
    const fetchMock = vi.fn(async (rawUrl: any, init?: RequestInit) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === "/trading/accounts/list") {
        return jsonResponse({ data: [{ account_id: "ACC1", account_type: "CASH" }] });
      }
      if (url.pathname === "/trading/orders/place") {
        placeCalls += 1;
        const body = JSON.parse(String(init?.body));
        clientOrderId = body.new_orders[0].client_order_id;
        return jsonResponse({ client_order_id: clientOrderId, order_id: "broker-100" });
      }
      if (url.pathname === "/trading/orders/cancel") {
        cancelCalls += 1;
        cancelled = true;
        return jsonResponse({ client_order_id: clientOrderId, order_id: "broker-100" });
      }
      if (url.pathname === "/trading/orders/get") {
        return jsonResponse({
          client_order_id: clientOrderId,
          orders: [{
            client_order_id: clientOrderId,
            order_id: "broker-100",
            status: cancelled ? "CANCELLED" : "SUBMITTED",
          }],
        });
      }
      throw new Error(`Unexpected test request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const report = await runSandboxCertification(input(userId, "webull"));
    expect(report).toMatchObject({
      provider: "webull",
      environment: "sandbox",
      accountId: "ACC1",
      clientOrderId,
      brokerOrderId: "broker-100",
      status: "certified",
      certified: true,
      cleanupConfirmed: true,
    });
    expect(clientOrderId).toHaveLength(32);
    expect(placeCalls).toBe(1);
    expect(cancelCalls).toBe(1);
    expect(report.checks.every((check) => check.passed)).toBe(true);
    expect(fetchMock.mock.calls.every((call) => String(call[0]).startsWith("https://api.sandbox.webull.com/"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain("sandbox-app-secret");
  });

  it("certifies Tradovate demo with one placement and numeric-ID cancel confirmation", async () => {
    const userId = await tradovateUser();
    let clientOrderId = "";
    let placeCalls = 0;
    let cancelCalls = 0;
    let cancelled = false;
    const fetchMock = vi.fn(async (rawUrl: any, init?: RequestInit) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === "/v1/auth/accessTokenRequest") return jsonResponse({ accessToken: "demo-token" });
      if (url.pathname === "/v1/account/list") {
        return jsonResponse([{ id: 7, name: "DEMO-7", accountType: "DEMO" }]);
      }
      if (url.pathname === "/v1/order/placeorder") {
        placeCalls += 1;
        clientOrderId = JSON.parse(String(init?.body)).clOrdId;
        return jsonResponse({ orderId: 42 });
      }
      if (url.pathname === "/v1/order/cancelorder") {
        cancelCalls += 1;
        cancelled = true;
        expect(JSON.parse(String(init?.body))).toEqual({ orderId: 42 });
        return jsonResponse({ commandId: 99 });
      }
      if (url.pathname === "/v1/order/item") {
        expect(url.searchParams.get("id")).toBe("42");
        return jsonResponse({
          id: 42,
          accountId: 7,
          clOrdId: clientOrderId,
          ordStatus: cancelled ? "Canceled" : "Working",
        });
      }
      throw new Error(`Unexpected test request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const report = await runSandboxCertification(input(userId, "tradovate"));
    expect(report).toMatchObject({
      provider: "tradovate",
      environment: "demo",
      accountId: "7",
      accountSpec: "DEMO-7",
      brokerOrderId: "42",
      status: "certified",
      certified: true,
      cleanupConfirmed: true,
    });
    expect(placeCalls).toBe(1);
    expect(cancelCalls).toBe(1);
    expect(report.checks.every((check) => check.passed)).toBe(true);
    expect(fetchMock.mock.calls.every((call) => String(call[0]).startsWith("https://demo.tradovateapi.com/"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain("demo-password");
    expect(JSON.stringify(report)).not.toContain("demo-token");
  });

  it("supports account preflight without creating an intent or submitting an order", async () => {
    const userId = await webullUser();
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ account_id: "ACC1", account_type: "CASH" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const report = await runSandboxCertification({
      ...input(userId, "webull"),
      confirmSandboxOrder: false,
    });
    expect(report).toMatchObject({ status: "preflight_only", certified: false, cleanupConfirmed: false });
    expect(report.intentId).toBeUndefined();
    expect(report.checks).toEqual([expect.objectContaining({ name: "environment_and_exact_account", passed: true })]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("replays an unknown Webull outcome without a second broker submission", async () => {
    const userId = await webullUser();
    let placeCalls = 0;
    const fetchMock = vi.fn(async (rawUrl: any) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === "/trading/accounts/list") {
        return jsonResponse({ data: [{ account_id: "ACC1", account_type: "CASH" }] });
      }
      if (url.pathname === "/trading/orders/place") {
        placeCalls += 1;
        throw new Error("simulated submission timeout");
      }
      return jsonResponse({ message: "Order not present" }, 417);
    });
    vi.stubGlobal("fetch", fetchMock);

    const report = await runSandboxCertification({ ...input(userId, "webull"), timeoutMs: 0 });
    expect(report.status).toBe("failed");
    expect(report.certified).toBe(false);
    expect(report.cleanupConfirmed).toBe(false);
    expect(placeCalls).toBe(1);
    expect(report.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "same_intent_replay_without_resubmission", passed: true }),
      expect.objectContaining({ name: "ambiguous_or_rejected_outcome_fails_closed", passed: false }),
    ]));
  });

  it("never counts an already-filled order as cancellation certification", async () => {
    const userId = await webullUser();
    let clientOrderId = "";
    let placeCalls = 0;
    let cancelCalls = 0;
    const fetchMock = vi.fn(async (rawUrl: any, init?: RequestInit) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === "/trading/accounts/list") {
        return jsonResponse({ data: [{ account_id: "ACC1", account_type: "CASH" }] });
      }
      if (url.pathname === "/trading/orders/place") {
        placeCalls += 1;
        clientOrderId = JSON.parse(String(init?.body)).new_orders[0].client_order_id;
        return jsonResponse({ client_order_id: clientOrderId, order_id: "broker-filled" });
      }
      if (url.pathname === "/trading/orders/cancel") {
        cancelCalls += 1;
        return jsonResponse({ client_order_id: clientOrderId, order_id: "broker-filled" });
      }
      if (url.pathname === "/trading/orders/get") {
        return jsonResponse({
          client_order_id: clientOrderId,
          orders: [{ client_order_id: clientOrderId, order_id: "broker-filled", status: "FILLED" }],
        });
      }
      throw new Error(`Unexpected test request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const report = await runSandboxCertification({ ...input(userId, "webull"), timeoutMs: 0 });
    expect(report.status).toBe("failed");
    expect(report.certified).toBe(false);
    expect(report.cleanupConfirmed).toBe(true);
    expect(report.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "order_requires_cancellation", passed: false }),
    ]));
    expect(placeCalls).toBe(1);
    expect(cancelCalls).toBe(0);
  });

  it("does not resubmit or recertify when a completed intent ID is reused", async () => {
    const userId = await webullUser();
    const intentId = randomUUID();
    let clientOrderId = "";
    let placeCalls = 0;
    let cancelCalls = 0;
    let cancelled = false;
    const fetchMock = vi.fn(async (rawUrl: any, init?: RequestInit) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === "/trading/accounts/list") {
        return jsonResponse({ data: [{ account_id: "ACC1", account_type: "CASH" }] });
      }
      if (url.pathname === "/trading/orders/place") {
        placeCalls += 1;
        clientOrderId = JSON.parse(String(init?.body)).new_orders[0].client_order_id;
        return jsonResponse({ client_order_id: clientOrderId, order_id: "broker-replay" });
      }
      if (url.pathname === "/trading/orders/cancel") {
        cancelCalls += 1;
        cancelled = true;
        return jsonResponse({ client_order_id: clientOrderId, order_id: "broker-replay" });
      }
      if (url.pathname === "/trading/orders/get") {
        return jsonResponse({
          client_order_id: clientOrderId,
          orders: [{
            client_order_id: clientOrderId,
            order_id: "broker-replay",
            status: cancelled ? "CANCELLED" : "SUBMITTED",
          }],
        });
      }
      throw new Error(`Unexpected test request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = await runSandboxCertification({ ...input(userId, "webull"), intentId });
    const second = await runSandboxCertification({ ...input(userId, "webull"), intentId });
    expect(first.status).toBe("certified");
    expect(second.status).toBe("failed");
    expect(second.certified).toBe(false);
    expect(second.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "same_intent_replay_without_resubmission", passed: false }),
    ]));
    expect(placeCalls).toBe(1);
    expect(cancelCalls).toBe(1);
  });

  it("sanitizes failed cancellation evidence and leaves unresolved cleanup visible", async () => {
    const userId = await webullUser();
    let clientOrderId = "";
    let cancelCalls = 0;
    const fetchMock = vi.fn(async (rawUrl: any, init?: RequestInit) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === "/trading/accounts/list") {
        return jsonResponse({ data: [{ account_id: "ACC1", account_type: "CASH" }] });
      }
      if (url.pathname === "/trading/orders/place") {
        clientOrderId = JSON.parse(String(init?.body)).new_orders[0].client_order_id;
        return jsonResponse({ client_order_id: clientOrderId, order_id: "broker-cancel-failure" });
      }
      if (url.pathname === "/trading/orders/cancel") {
        cancelCalls += 1;
        return jsonResponse({ error: "do-not-export-broker-body", password: "sandbox-app-secret" }, 400);
      }
      if (url.pathname === "/trading/orders/get") {
        return jsonResponse({
          client_order_id: clientOrderId,
          orders: [{ client_order_id: clientOrderId, order_id: "broker-cancel-failure", status: "WORKING" }],
        });
      }
      throw new Error(`Unexpected test request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const report = await runSandboxCertification({ ...input(userId, "webull"), timeoutMs: 0 });
    const serialized = JSON.stringify(report);
    expect(report.status).toBe("failed");
    expect(report.cleanupConfirmed).toBe(false);
    expect(cancelCalls).toBe(1);
    expect(serialized).not.toContain("do-not-export-broker-body");
    expect(serialized).not.toContain("sandbox-app-secret");
    expect(report.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "cancellation_acknowledged", passed: false }),
    ]));
  });

  it("refuses Tradovate detail that does not match the pinned account and client ID", async () => {
    const userId = await tradovateUser();
    let clientOrderId = "";
    let cancelCalls = 0;
    const fetchMock = vi.fn(async (rawUrl: any, init?: RequestInit) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === "/v1/auth/accessTokenRequest") return jsonResponse({ accessToken: "demo-token" });
      if (url.pathname === "/v1/account/list") return jsonResponse([{ id: 7, name: "DEMO-7", accountType: "DEMO" }]);
      if (url.pathname === "/v1/order/placeorder") {
        clientOrderId = JSON.parse(String(init?.body)).clOrdId;
        return jsonResponse({ orderId: 42 });
      }
      if (url.pathname === "/v1/order/cancelorder") {
        cancelCalls += 1;
        return jsonResponse({ commandId: 99 });
      }
      if (url.pathname === "/v1/order/item") {
        return jsonResponse({ id: 42, accountId: 999, clOrdId: clientOrderId, ordStatus: "Working" });
      }
      throw new Error(`Unexpected test request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const report = await runSandboxCertification({ ...input(userId, "tradovate"), timeoutMs: 0 });
    expect(report.status).toBe("failed");
    expect(report.certified).toBe(false);
    expect(cancelCalls).toBe(0);
    expect(report.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "exact_id_order_detail", passed: false }),
    ]));
  });
});
