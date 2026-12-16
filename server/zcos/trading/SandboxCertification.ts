import { randomUUID } from "crypto";

import type { ExternalOrderProvider, ExternalOrderStatus } from "../../../shared/trading-types";
import { redactRuntimeValue } from "../../services/RuntimeLogger";
import {
  executeExternalOrder,
  getExternalOrderIntent,
  normalizeBrokerOrderStatus,
  reconcileExternalOrderIntents,
  type ExternalOrderExecutionInput,
} from "./ExternalOrderLifecycle";
import {
  cancelTradovateOrder,
  getTradovateOrder,
  getTradovateStatus,
  listTradovateOrders,
  placeTradovateOrder,
} from "./TradovateBridge";
import {
  cancelWebullOrder,
  getWebullOrder,
  placeWebullPaperOrder,
  testWebullConnection,
} from "./WebullBridge";

const TERMINAL = new Set<ExternalOrderStatus>(["filled", "cancelled", "rejected"]);
const LIMITATIONS = [
  "This evidence covers one broker sandbox/demo order lifecycle only; it does not certify live trading.",
  "Order-state certification does not reconcile cash, positions, fees, actual fill prices, or account-wide risk.",
  "A terminal order does not prove that an account or position is flat.",
  "ZILLION_LIVE_TRADING_CERTIFIED remains an independent production operator gate.",
];

export interface SandboxCertificationInput {
  userId: string;
  provider: ExternalOrderProvider;
  accountId: string;
  accountSpec?: string;
  symbol: string;
  limitPrice: number;
  confirmSandboxOrder: boolean;
  intentId?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface SandboxCertificationCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface SandboxCertificationReport {
  schemaVersion: 1;
  provider: ExternalOrderProvider;
  environment: "sandbox" | "demo";
  userId: string;
  accountId: string;
  accountSpec?: string;
  symbol: string;
  quantity: 1;
  limitPrice: number;
  intentId?: string;
  clientOrderId?: string;
  brokerOrderId?: string;
  startedAt: string;
  completedAt: string;
  status: "certified" | "failed" | "preflight_only";
  certified: boolean;
  cleanupConfirmed: boolean;
  checks: SandboxCertificationCheck[];
  failure?: string;
  cleanupError?: string;
  limitations: string[];
}

interface BrokerLookup {
  connected: boolean;
  order: unknown | null;
  note: string;
}

function cleanMessage(value: unknown): string {
  return String(redactRuntimeValue(value instanceof Error ? value.message : value) || "Unknown certification error.").slice(0, 800);
}

function rawStatus(order: any): string {
  return String(order?.ordStatus ?? order?.status ?? order?.orderStatus ?? order?.order_status ?? order?.state ?? "");
}

function orderStatus(order: unknown): ExternalOrderStatus | null {
  return order ? normalizeBrokerOrderStatus(rawStatus(order)) : null;
}

function numericBrokerOrderId(order: any): number | null {
  const value = order?.id ?? order?.orderId;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function exactTradovateClientMatch(orders: unknown[], clientOrderId: string, accountId: string): unknown | null {
  const matches = orders.filter((order: any) =>
    String(order?.clOrdId || "") === clientOrderId && String(order?.accountId || "") === accountId
  );
  return matches.length === 1 ? matches[0] : null;
}

function validateInput(input: SandboxCertificationInput): void {
  if (!input.userId.trim() || !input.accountId.trim()) throw new Error("A durable owner ID and exact sandbox/demo account ID are required.");
  if (!/^[A-Z0-9][A-Z0-9.!-]{0,127}$/i.test(input.symbol.trim())) throw new Error("A valid certification symbol or contract is required.");
  if (!Number.isFinite(input.limitPrice) || input.limitPrice <= 0) throw new Error("A positive finite, deliberately non-marketable limit price is required.");
  const timeoutMs = input.timeoutMs ?? 20_000;
  const pollIntervalMs = input.pollIntervalMs ?? 1_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 120_000) {
    throw new Error("Certification timeout must be a whole number between 0 and 120000 ms.");
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 10_000) {
    throw new Error("Certification poll interval must be a whole number between 1 and 10000 ms.");
  }
}

async function lookupExactOrder(
  input: SandboxCertificationInput,
  clientOrderId: string,
  brokerOrderId?: string,
): Promise<BrokerLookup> {
  if (input.provider === "webull") {
    return getWebullOrder(input.userId, clientOrderId, "sandbox", input.accountId);
  }
  const numericId = numericBrokerOrderId({ id: brokerOrderId ? Number(brokerOrderId) : undefined });
  if (numericId) {
    const detail = await getTradovateOrder(input.userId, numericId, "demo");
    if (!detail.connected || !detail.order) return detail;
    const order: any = detail.order;
    if (String(order.accountId || "") !== input.accountId || String(order.clOrdId || "") !== clientOrderId) {
      return {
        connected: true,
        order: null,
        note: "Tradovate order detail did not exactly match both the pinned account and client order ID.",
      };
    }
    return detail;
  }
  const listed = await listTradovateOrders(input.userId, "demo");
  return {
    connected: listed.connected,
    order: listed.connected ? exactTradovateClientMatch(listed.orders, clientOrderId, input.accountId) : null,
    note: listed.connected ? "Searched Tradovate orders by exact account and clOrdId." : listed.note,
  };
}

async function waitForOrder(
  input: SandboxCertificationInput,
  clientOrderId: string,
  brokerOrderId: string | undefined,
  predicate: (order: unknown) => boolean,
): Promise<BrokerLookup> {
  const timeoutMs = input.timeoutMs ?? 20_000;
  const pollIntervalMs = input.pollIntervalMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;
  let latest: BrokerLookup = { connected: false, order: null, note: "Order lookup did not run." };
  do {
    latest = await lookupExactOrder(input, clientOrderId, brokerOrderId);
    if (latest.order && predicate(latest.order)) return latest;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  } while (Date.now() <= deadline);
  return latest;
}

function orderBrokerId(order: any, fallback?: string): string | undefined {
  const value = order?.order_id ?? order?.orderId ?? order?.id ?? fallback;
  return value === undefined || value === null || !String(value) ? fallback : String(value);
}

async function preflight(input: SandboxCertificationInput): Promise<{ accountSpec?: string; detail: string }> {
  if (input.provider === "webull") {
    const result = await testWebullConnection(input.userId, {
      expectedMode: "sandbox",
      expectedAccountId: input.accountId,
    });
    if (!result.ok || result.selectedAccountId !== input.accountId) {
      throw new Error(`Webull sandbox account preflight failed: ${result.message}`);
    }
    return { detail: `Webull sandbox returned the exact account among ${result.accountCount || 0} account(s).` };
  }

  const status = await getTradovateStatus(input.userId, "demo");
  const account = status.accounts.find((candidate) => String(candidate.id) === input.accountId);
  if (!status.connected || !status.accounts.length || !account) {
    throw new Error(`Tradovate demo account preflight failed: ${status.note}`);
  }
  if (input.accountSpec && account.name !== input.accountSpec) {
    throw new Error("The pinned Tradovate accountSpec does not match the broker-returned account name.");
  }
  return {
    accountSpec: account.name,
    detail: `Tradovate demo returned exact account ${account.id} with its broker-supplied account specification.`,
  };
}

/**
 * Runs a bounded sandbox/demo certification. It never enables live trading and
 * never submits unless confirmSandboxOrder is explicitly true. A failed run is
 * still not certified even when cleanup succeeds.
 */
export async function runSandboxCertification(
  rawInput: SandboxCertificationInput,
): Promise<SandboxCertificationReport> {
  const input: SandboxCertificationInput = {
    ...rawInput,
    userId: rawInput.userId.trim(),
    accountId: rawInput.accountId.trim(),
    symbol: rawInput.symbol.trim().toUpperCase(),
  };
  const startedAt = new Date().toISOString();
  const report: SandboxCertificationReport = {
    schemaVersion: 1,
    provider: input.provider,
    environment: input.provider === "webull" ? "sandbox" : "demo",
    userId: input.userId,
    accountId: input.accountId,
    accountSpec: input.accountSpec,
    symbol: input.symbol,
    quantity: 1,
    limitPrice: input.limitPrice,
    startedAt,
    completedAt: startedAt,
    status: "failed",
    certified: false,
    cleanupConfirmed: false,
    checks: [],
    limitations: [...LIMITATIONS],
  };
  let submissions = 0;
  let cancelAttempts = 0;
  let latestOrder: unknown = null;
  let failed = false;

  const check = (name: string, passed: boolean, detail: string, required = true): void => {
    report.checks.push({ name, passed, detail: cleanMessage(detail) });
    if (required && !passed) throw new Error(detail);
  };

  try {
    validateInput(input);
    const account = await preflight(input);
    report.accountSpec = account.accountSpec || report.accountSpec;
    check("environment_and_exact_account", true, account.detail);

    if (!input.confirmSandboxOrder) {
      report.status = "preflight_only";
      return report;
    }

    const intentId = input.intentId || randomUUID();
    report.intentId = intentId;
    const executionInput: ExternalOrderExecutionInput = {
      userId: input.userId,
      provider: input.provider,
      environment: input.provider === "webull" ? "sandbox" : "demo",
      accountId: input.accountId,
      intentId,
      request: {
        symbol: input.symbol,
        side: "BUY",
        quantity: 1,
        orderType: "LIMIT",
        limitPrice: input.limitPrice,
        certification: "sandbox-order-lifecycle-v1",
      },
    };
    const submit = async (clientOrderId: string) => {
      submissions += 1;
      if (input.provider === "webull") {
        const result = await placeWebullPaperOrder(input.userId, {
          symbol: input.symbol,
          side: "BUY",
          quantity: 1,
          orderType: "LIMIT",
          limitPrice: input.limitPrice,
          clientOrderId,
        });
        return {
          outcome: result.outcome || "rejected",
          brokerOrderId: result.orderId,
          message: result.message,
        };
      }
      const result = await placeTradovateOrder(input.userId, {
        accountId: Number(input.accountId),
        accountSpec: report.accountSpec || "",
        action: "Buy",
        symbol: input.symbol,
        orderQty: 1,
        orderType: "Limit",
        price: input.limitPrice,
        clientOrderId,
      }, "demo");
      if ("error" in result) return { outcome: result.outcome, message: result.error };
      return {
        outcome: "accepted" as const,
        brokerOrderId: String(result.orderId),
        message: `Tradovate acknowledged order ${result.orderId}; acknowledgment is not a fill.`,
      };
    };

    const first = await executeExternalOrder(executionInput, submit);
    report.clientOrderId = first.intent.clientOrderId;
    report.brokerOrderId = first.intent.brokerOrderId;
    const durable = await getExternalOrderIntent(input.userId, input.provider, intentId);
    check("durable_order_intent", durable?.id === intentId, "The exact owner/provider/account/environment intent is durably stored.");

    const submissionsBeforeReplay = submissions;
    const replay = await executeExternalOrder(executionInput, submit);
    check(
      "same_intent_replay_without_resubmission",
      replay.replayed && submissions === submissionsBeforeReplay && submissions === 1,
      `Replayed=${replay.replayed}; broker submissions=${submissions}.`,
    );
    check(
      "ambiguous_or_rejected_outcome_fails_closed",
      first.intent.status === "submitted" || first.intent.status === "partially_filled",
      `Initial durable status is ${first.intent.status}; unknown and rejected outcomes do not pass certification.`,
    );

    const initialLookup = await waitForOrder(
      input,
      first.intent.clientOrderId,
      first.intent.brokerOrderId,
      (order) => Boolean(orderStatus(order)),
    );
    latestOrder = initialLookup.order;
    report.brokerOrderId = orderBrokerId(latestOrder, report.brokerOrderId);
    check(
      "exact_id_order_detail",
      Boolean(latestOrder),
      latestOrder ? "The broker returned the exact certification order." : initialLookup.note,
    );
    const initialReconciliation = await reconcileExternalOrderIntents(
      input.userId,
      input.provider,
      latestOrder ? [latestOrder] : [],
    );
    const initialItem = initialReconciliation.items.find((item) => item.intentId === intentId);
    check(
      "exact_id_reconciliation",
      Boolean(initialItem?.matched),
      initialItem?.matched ? `Reconciled as ${initialItem.status}.` : "No exact-ID reconciliation match was recorded.",
    );
    check(
      "order_requires_cancellation",
      !TERMINAL.has(orderStatus(latestOrder) as ExternalOrderStatus),
      `Pre-cancellation status is ${orderStatus(latestOrder) || "unrecognized"}; a terminal order cannot prove cancellation.`,
    );

    cancelAttempts += 1;
    if (input.provider === "webull") {
      const cancelled = await cancelWebullOrder(input.userId, first.intent.clientOrderId, "sandbox", input.accountId);
      check("cancellation_acknowledged", cancelled.outcome === "accepted", cancelled.message);
    } else {
      const orderId = numericBrokerOrderId(latestOrder) || Number(first.intent.brokerOrderId);
      const cancelled = await cancelTradovateOrder(input.userId, orderId, "demo");
      check(
        "cancellation_acknowledged",
        "commandId" in cancelled && cancelled.outcome === "accepted",
        "commandId" in cancelled
          ? `Tradovate acknowledged cancel command ${cancelled.commandId}; terminal confirmation is still required.`
          : cancelled.error,
      );
    }

    const finalLookup = await waitForOrder(
      input,
      first.intent.clientOrderId,
      report.brokerOrderId,
      (order) => TERMINAL.has(orderStatus(order) as ExternalOrderStatus),
    );
    latestOrder = finalLookup.order || latestOrder;
    report.brokerOrderId = orderBrokerId(latestOrder, report.brokerOrderId);
    check(
      "terminal_cancelled_state",
      orderStatus(finalLookup.order) === "cancelled",
      `Final broker status is ${orderStatus(finalLookup.order) || "unresolved"}.`,
    );
    report.cleanupConfirmed = true;

    const finalReconciliation = await reconcileExternalOrderIntents(
      input.userId,
      input.provider,
      finalLookup.order ? [finalLookup.order] : [],
    );
    const finalItem = finalReconciliation.items.find((item) => item.intentId === intentId);
    check(
      "terminal_state_reconciled",
      finalItem?.status === "cancelled" && finalItem.matched,
      finalItem ? `Durable intent reconciled as ${finalItem.status}.` : "The terminal intent was not reconciled.",
    );
    report.certified = report.checks.every((item) => item.passed) && report.cleanupConfirmed;
    report.status = report.certified ? "certified" : "failed";
  } catch (error) {
    failed = true;
    report.failure = cleanMessage(error);
    report.status = "failed";
  } finally {
    if (input.confirmSandboxOrder && report.intentId && report.clientOrderId && !report.cleanupConfirmed) {
      try {
        const existing = await getExternalOrderIntent(input.userId, input.provider, report.intentId);
        report.brokerOrderId = existing?.brokerOrderId || report.brokerOrderId;
        let lookup = await waitForOrder(
          input,
          report.clientOrderId,
          report.brokerOrderId,
          (order) => Boolean(orderStatus(order)),
        );
        latestOrder = lookup.order || latestOrder;
        report.brokerOrderId = orderBrokerId(latestOrder, report.brokerOrderId);
        if (!TERMINAL.has(orderStatus(latestOrder) as ExternalOrderStatus) && latestOrder && cancelAttempts === 0) {
          cancelAttempts += 1;
          if (input.provider === "webull") {
            await cancelWebullOrder(input.userId, report.clientOrderId, "sandbox", input.accountId);
          } else {
            const orderId = numericBrokerOrderId(latestOrder) || Number(report.brokerOrderId);
            await cancelTradovateOrder(input.userId, orderId, "demo");
          }
        }
        if (latestOrder && !TERMINAL.has(orderStatus(latestOrder) as ExternalOrderStatus)) {
          lookup = await waitForOrder(
            input,
            report.clientOrderId,
            report.brokerOrderId,
            (order) => TERMINAL.has(orderStatus(order) as ExternalOrderStatus),
          );
          latestOrder = lookup.order || latestOrder;
          report.brokerOrderId = orderBrokerId(latestOrder, report.brokerOrderId);
        }
        report.cleanupConfirmed = TERMINAL.has(orderStatus(latestOrder) as ExternalOrderStatus);
        if (report.cleanupConfirmed && latestOrder) {
          await reconcileExternalOrderIntents(input.userId, input.provider, [latestOrder]);
        }
      } catch (error) {
        report.cleanupError = cleanMessage(error);
      }
    }
    report.certified = !failed && report.checks.length > 0 && report.checks.every((item) => item.passed) && report.cleanupConfirmed;
    if (report.status !== "preflight_only") report.status = report.certified ? "certified" : "failed";
    report.completedAt = new Date().toISOString();
  }
  return report;
}
