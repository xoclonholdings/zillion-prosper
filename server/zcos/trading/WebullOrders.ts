import { randomUUID } from "crypto";

import type { ExecutionAdapterStatus } from "./ExecutionAdapterTypes";
import { getWebullStatus } from "./WebullAuth";
import { authorizeLiveOrderRisk, getLiveState } from "./LiveTradingEngine";
import {
  explainWebullAuthFailure,
  getWebullConnection,
  isWebullCredentialEnvironment,
  resolveActiveWebullCredential,
  webullFetch,
} from "./WebullShared";
import { isLiveTradingCertified } from "./LiveCertification";

/** Current Webull Trading API v3 stock-order contracts. */
const PLACE_ORDER_PATH = "/trading/orders/place";
const CANCEL_ORDER_PATH = "/trading/orders/cancel";
const ORDER_DETAIL_PATH = "/trading/orders/get";

type WebullEnvironment = "sandbox" | "production";

export interface WebullOrderInput {
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  orderType?: "LIMIT" | "MARKET";
  limitPrice?: number;
  clientOrderId?: string;
}

export interface WebullLiveOrderInput extends WebullOrderInput {
  riskAmount: number;
}

export interface WebullOrderResult {
  ok: boolean;
  /** `unknown` means a transport/server failure may have reached the broker. */
  outcome?: "accepted" | "rejected" | "unknown";
  orderId?: string;
  clientOrderId?: string;
  environment: ExecutionAdapterStatus["mode"];
  message: string;
}

interface WebullAcknowledgment {
  clientOrderId: string;
  orderId?: string;
}

function orderIdValue(value: unknown): string | undefined {
  if (value === undefined || value === null || !String(value).trim()) return undefined;
  return String(value);
}

function acknowledgmentCandidates(data: any): any[] {
  if (!data || typeof data !== "object") return [];
  const candidates = [data];
  for (const key of ["data", "orders", "new_orders"]) {
    const value = data[key];
    if (Array.isArray(value)) candidates.push(...value);
    else if (value && typeof value === "object") candidates.push(value);
  }
  return candidates;
}

/**
 * HTTP 200 is not sufficient evidence of an order acknowledgment. Require the
 * exact client ID returned by Webull; never substitute our own ID as a broker ID.
 */
function extractAcknowledgment(data: any, clientOrderId: string): WebullAcknowledgment | null {
  for (const candidate of acknowledgmentCandidates(data)) {
    const acknowledgedClientId = orderIdValue(candidate?.client_order_id ?? candidate?.clientOrderId);
    if (acknowledgedClientId !== clientOrderId) continue;
    return {
      clientOrderId,
      orderId: orderIdValue(candidate?.order_id ?? candidate?.orderId),
    };
  }
  return null;
}

function validateOrder(input: WebullOrderInput, clientOrderId: string): string | null {
  if (!/^[A-Z0-9][A-Z0-9.-]{0,31}$/i.test(input.symbol.trim())) return "A valid stock symbol is required.";
  if (!Number.isInteger(input.quantity) || input.quantity < 1) return "Webull stock quantity must be a positive whole number.";
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(clientOrderId)) {
    return "Webull client order ID must contain 1-32 letters, numbers, underscores, or hyphens.";
  }
  if ((input.orderType || "LIMIT") === "LIMIT" && (!Number.isFinite(input.limitPrice) || Number(input.limitPrice) <= 0)) {
    return "A positive finite limit price is required for a Webull limit order.";
  }
  return null;
}

/** Place one order against the currently resolved account and environment. */
export async function placeWebullOrder(userId: string, input: WebullOrderInput): Promise<WebullOrderResult> {
  const status = await getWebullStatus(userId);
  if (!status.connected || !status.saved?.accountId) {
    return {
      ok: false,
      environment: status.mode,
      message: status.note || "Webull is not connected with a saved account id.",
    };
  }
  const connection = await getWebullConnection(userId);
  const candidate = resolveActiveWebullCredential(connection);
  if (!candidate) {
    return { ok: false, environment: status.mode, message: "No Webull credentials available." };
  }

  const clientOrderId = input.clientOrderId || randomUUID().replace(/-/g, "");
  const validationError = validateOrder(input, clientOrderId);
  if (validationError) {
    return { ok: false, outcome: "rejected", clientOrderId, environment: candidate.mode, message: validationError };
  }

  const orderType = input.orderType || "LIMIT";
  const order: Record<string, unknown> = {
    client_order_id: clientOrderId,
    combo_type: "NORMAL",
    symbol: input.symbol.toUpperCase(),
    instrument_type: "EQUITY",
    market: "US",
    order_type: orderType,
    quantity: String(input.quantity),
    support_trading_session: "CORE",
    side: input.side,
    time_in_force: "DAY",
    entrust_type: "QTY",
  };
  if (orderType === "LIMIT") order.limit_price = String(input.limitPrice);

  const result = await webullFetch({
    host: candidate.endpoint,
    path: PLACE_ORDER_PATH,
    method: "POST",
    appKey: candidate.appKey,
    appSecret: candidate.appSecret,
    body: { account_id: status.saved.accountId, new_orders: [order] },
    extraHeaders: { category: "US_STOCK" },
  });

  if (result.error) {
    return {
      ok: false,
      outcome: "unknown",
      clientOrderId,
      environment: candidate.mode,
      message: `Could not reach Webull: ${result.error}. The order outcome is unknown; reconcile the client order id before any retry.`,
    };
  }
  if (!result.ok) {
    const ambiguous = result.status === 408 || result.status === 409 || (result.status || 0) >= 500;
    return {
      ok: false,
      outcome: ambiguous ? "unknown" : "rejected",
      clientOrderId,
      environment: candidate.mode,
      message: explainWebullAuthFailure(
        `HTTP ${result.status}${result.status === 401 ? " Unauthorized" : ""}`,
        candidate.endpoint,
      ),
    };
  }

  const acknowledgment = extractAcknowledgment(result.data, clientOrderId);
  if (!acknowledgment) {
    return {
      ok: false,
      outcome: "unknown",
      clientOrderId,
      environment: candidate.mode,
      message: "Webull returned HTTP success without an exact client-order acknowledgment. The outcome is unknown; query order detail before any retry.",
    };
  }
  return {
    ok: true,
    outcome: "accepted",
    orderId: acknowledgment.orderId,
    clientOrderId,
    environment: candidate.mode,
    message: `Webull acknowledged the ${input.side} ${orderType} order for ${input.quantity} ${input.symbol.toUpperCase()}. Acceptance is not a fill.`,
  };
}

/** External-paper placement is restricted to the official Webull sandbox host. */
export async function placeWebullPaperOrder(userId: string, input: WebullOrderInput): Promise<WebullOrderResult> {
  const connection = await getWebullConnection(userId);
  const candidate = resolveActiveWebullCredential(connection);
  if (!candidate) {
    return { ok: false, environment: "unknown", message: "No Webull credentials available." };
  }
  if (!isWebullCredentialEnvironment(candidate, "sandbox")) {
    return {
      ok: false,
      outcome: "rejected",
      environment: candidate.mode,
      message: `Refused: external paper trading requires the official Webull sandbox endpoint and a sandbox connection, but the active connection is ${candidate.mode} on ${candidate.endpoint}.`,
    };
  }
  return placeWebullOrder(userId, input);
}

/** Close only against the entry environment and account. */
export async function placeWebullCloseOrder(
  userId: string,
  input: WebullOrderInput,
  expectedEnvironment: WebullEnvironment,
  expectedAccountId?: string,
): Promise<WebullOrderResult> {
  const [status, connection] = await Promise.all([
    getWebullStatus(userId),
    getWebullConnection(userId),
  ]);
  const candidate = resolveActiveWebullCredential(connection);
  if (!candidate) {
    return { ok: false, environment: "unknown", message: "No Webull credentials available." };
  }
  if (candidate.mode !== expectedEnvironment) {
    return {
      ok: false,
      outcome: "rejected",
      environment: candidate.mode,
      message: `Refused: the trade belongs to ${expectedEnvironment}, but the current Webull connection is ${candidate.mode}. Reconnect the original environment before closing.`,
    };
  }
  if (expectedAccountId && status.saved?.accountId !== expectedAccountId) {
    return {
      ok: false,
      outcome: "rejected",
      environment: candidate.mode,
      message: "Refused: the current Webull account differs from the account used for entry. Reconnect the original account before closing.",
    };
  }
  return placeWebullOrder(userId, input);
}

/** Live placement retains every production governance and numeric-risk gate. */
export async function placeWebullLiveOrder(userId: string, input: WebullLiveOrderInput): Promise<WebullOrderResult> {
  const connection = await getWebullConnection(userId);
  const candidate = resolveActiveWebullCredential(connection);
  if (!candidate) {
    return { ok: false, environment: "unknown", message: "No Webull credentials available." };
  }
  if (!isWebullCredentialEnvironment(candidate, "production")) {
    return {
      ok: false,
      outcome: "rejected",
      environment: candidate.mode,
      message: `Refused: live orders require the official Webull production endpoint and a production connection, but the active connection is ${candidate.mode} on ${candidate.endpoint}.`,
    };
  }
  const live = await getLiveState(userId);
  if (!live.canExecute) {
    return {
      ok: false,
      outcome: "rejected",
      environment: candidate.mode,
      message: `Refused by live-trading governance: ${live.blockers.join(" ")}`,
    };
  }
  if (!isLiveTradingCertified()) {
    return {
      ok: false,
      outcome: "rejected",
      environment: candidate.mode,
      message: "Live trading is blocked until ZILLION Prosper receives separate production certification.",
    };
  }
  const risk = await authorizeLiveOrderRisk(userId, input.riskAmount);
  if (!risk.authorized) {
    return {
      ok: false,
      outcome: "rejected",
      environment: candidate.mode,
      message: `Refused by live numeric risk limits: ${risk.blockers.join(" ")}`,
    };
  }
  return placeWebullOrder(userId, input);
}

async function resolvePinnedAccount(
  userId: string,
  expectedEnvironment: WebullEnvironment,
  expectedAccountId: string,
): Promise<
  { candidate: NonNullable<ReturnType<typeof resolveActiveWebullCredential>>; accountId: string } |
  { error: WebullOrderResult }
> {
  const [status, connection] = await Promise.all([getWebullStatus(userId), getWebullConnection(userId)]);
  const candidate = resolveActiveWebullCredential(connection);
  if (!candidate || !isWebullCredentialEnvironment(candidate, expectedEnvironment)) {
    return {
      error: {
        ok: false,
        outcome: "rejected",
        environment: candidate?.mode || status.mode,
        message: `Refused: this operation is pinned to the official Webull ${expectedEnvironment} environment.`,
      },
    };
  }
  if (!expectedAccountId || status.saved?.accountId !== expectedAccountId) {
    return {
      error: {
        ok: false,
        outcome: "rejected",
        environment: candidate.mode,
        message: "Refused: the selected Webull account does not exactly match the pinned account.",
      },
    };
  }
  return { candidate, accountId: expectedAccountId };
}

/** Request cancellation by account and exact client ID; confirmation is separate. */
export async function cancelWebullOrder(
  userId: string,
  clientOrderId: string,
  expectedEnvironment: WebullEnvironment,
  expectedAccountId: string,
): Promise<WebullOrderResult> {
  const pinned = await resolvePinnedAccount(userId, expectedEnvironment, expectedAccountId);
  if ("error" in pinned) return pinned.error;
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(clientOrderId)) {
    return {
      ok: false,
      outcome: "rejected",
      clientOrderId,
      environment: expectedEnvironment,
      message: "A valid Webull client order ID is required for cancellation.",
    };
  }
  const result = await webullFetch({
    host: pinned.candidate.endpoint,
    path: CANCEL_ORDER_PATH,
    method: "POST",
    appKey: pinned.candidate.appKey,
    appSecret: pinned.candidate.appSecret,
    body: { account_id: pinned.accountId, client_order_id: clientOrderId },
    extraHeaders: { category: "US_STOCK" },
  });
  if (result.error) {
    return {
      ok: false,
      outcome: "unknown",
      clientOrderId,
      environment: expectedEnvironment,
      message: `Webull cancellation outcome is unknown: ${result.error}. Query order detail; do not assume cancellation.`,
    };
  }
  if (!result.ok) {
    const ambiguous = result.status === 408 || result.status === 409 || (result.status || 0) >= 500;
    return {
      ok: false,
      outcome: ambiguous ? "unknown" : "rejected",
      clientOrderId,
      environment: expectedEnvironment,
      message: `Webull cancellation was not acknowledged (HTTP ${result.status}). Query exact order detail before any further action.`,
    };
  }
  const acknowledgment = extractAcknowledgment(result.data, clientOrderId);
  if (!acknowledgment) {
    return {
      ok: false,
      outcome: "unknown",
      clientOrderId,
      environment: expectedEnvironment,
      message: "Webull cancellation returned HTTP success without an exact acknowledgment. Query order detail.",
    };
  }
  return {
    ok: true,
    outcome: "accepted",
    orderId: acknowledgment.orderId,
    clientOrderId,
    environment: expectedEnvironment,
    message: "Webull acknowledged the cancellation request. The order is not cancelled until order detail confirms a terminal state.",
  };
}

/** Latest detail for one exact order, preferred over delayed history/open lists. */
export async function getWebullOrder(
  userId: string,
  clientOrderId: string,
  expectedEnvironment: WebullEnvironment,
  expectedAccountId: string,
): Promise<{ connected: boolean; order: unknown | null; note: string }> {
  const pinned = await resolvePinnedAccount(userId, expectedEnvironment, expectedAccountId);
  if ("error" in pinned) return { connected: false, order: null, note: pinned.error.message };
  const result = await webullFetch({
    host: pinned.candidate.endpoint,
    path: ORDER_DETAIL_PATH,
    appKey: pinned.candidate.appKey,
    appSecret: pinned.candidate.appSecret,
    query: { account_id: pinned.accountId, client_order_id: clientOrderId },
  });
  if (!result.ok) {
    return {
      connected: false,
      order: null,
      note: result.error || `Webull order detail failed (HTTP ${result.status}). No broker response body was retained.`,
    };
  }
  const orders = acknowledgmentCandidates(result.data).filter((candidate) =>
    orderIdValue(candidate?.client_order_id ?? candidate?.clientOrderId) === clientOrderId
  );
  const order = orders.find((candidate) =>
    candidate?.ordStatus ?? candidate?.status ?? candidate?.orderStatus ?? candidate?.order_status ?? candidate?.state
  ) || orders[0];
  return {
    connected: true,
    order: order || null,
    note: orders.length ? "Webull returned the exact client order." : "Webull returned no exact client order match.",
  };
}
