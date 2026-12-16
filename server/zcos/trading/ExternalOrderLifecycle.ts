import { createHash } from "crypto";

import type {
  ExternalOrderIntent,
  ExternalOrderProvider,
  ExternalOrderStatus,
  PaperTrade,
} from "../../../shared/trading-types";
import {
  createTradingObjectOnce,
  listTradingObjects,
  readTradingObject,
  writeTradingObject,
} from "./tradingPersistence";
import { TradingStore } from "./TradingStore";

const INTENT_SCOPE = "external-order-intent";
const TRADE_LINK_SCOPE = "external-order-trade-link";
const ACTIVE_STATUSES = new Set<ExternalOrderStatus>([
  "submitting",
  "submitted",
  "partially_filled",
  "unknown",
]);

export interface BrokerSubmission {
  outcome: "accepted" | "rejected" | "unknown";
  brokerOrderId?: string;
  message: string;
}

export interface ExternalOrderExecutionInput {
  userId: string;
  provider: ExternalOrderProvider;
  environment: "sandbox" | "production" | "demo" | "live";
  accountId?: string;
  intentId: string;
  request: Record<string, unknown>;
}

export interface ExternalOrderExecutionResult {
  intent: ExternalOrderIntent;
  replayed: boolean;
}

export interface ExternalOrderReconciliationItem {
  intentId: string;
  clientOrderId: string;
  brokerOrderId?: string;
  previousStatus: ExternalOrderStatus;
  status: ExternalOrderStatus;
  matched: boolean;
  changed: boolean;
  issue?: "broker_order_not_found" | "unrecognized_broker_status";
}

export interface ExternalOrderReconciliationReport {
  userId: string;
  provider: ExternalOrderProvider;
  reconciledAt: string;
  examined: number;
  updated: number;
  attentionRequired: number;
  items: ExternalOrderReconciliationItem[];
}

export class ExternalOrderConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalOrderConflictError";
  }
}

function storageKey(userId: string, provider: ExternalOrderProvider, intentId: string): string {
  return `${userId}:${provider}:${intentId}`;
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Order intent contains a non-finite number.");
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object" && value) {
    const source = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] === undefined) continue;
      normalized[key] = normalize(source[key]);
    }
    return normalized;
  }
  throw new Error("Order intent contains an unsupported value.");
}

function requestHash(request: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(normalize(request))).digest("hex");
}

function validateIntentId(intentId: string): string {
  const clean = intentId.trim();
  if (!/^[a-zA-Z0-9_-]{16,100}$/.test(clean)) {
    throw new Error("A stable orderIntentId or Idempotency-Key containing 16-100 letters, numbers, underscores, or hyphens is required.");
  }
  return clean;
}

function clientOrderId(input: ExternalOrderExecutionInput): string {
  const intentId = input.intentId.trim();
  if (input.provider === "webull") {
    // Webull currently allows at most 32 characters. Hash the complete durable
    // binding rather than truncating a readable UUID, which would discard its
    // uniqueness and could collide across owners or accounts.
    const binding = JSON.stringify([
      input.userId,
      input.provider,
      input.environment,
      input.accountId || "",
      intentId,
    ]);
    return `zarw_${createHash("sha256").update(binding).digest("hex").slice(0, 27)}`;
  }
  return `zar_${intentId.replace(/[^a-zA-Z0-9_-]/g, "")}`.slice(0, 64);
}

function sameRequest(existing: ExternalOrderIntent, input: ExternalOrderExecutionInput): void {
  if (
    existing.userId !== input.userId ||
    existing.provider !== input.provider ||
    existing.environment !== input.environment ||
    (existing.accountId || "") !== (input.accountId || "") ||
    existing.requestHash !== requestHash(input.request)
  ) {
    throw new ExternalOrderConflictError(
      "This order intent was already used for a different order, environment, or account. Prepare a fresh intent instead of resubmitting changed instructions.",
    );
  }
}

/**
 * Executes at most one broker submission for a durable intent. The initial
 * claim is atomic in PostgreSQL. Concurrent requests, retries, rejected
 * orders, and accepted orders all return the stored intent without calling
 * the broker again. A transport failure becomes `unknown`; it is never
 * automatically retried because the broker may have accepted the order.
 */
export async function executeExternalOrder(
  input: ExternalOrderExecutionInput,
  submit: (clientOrderId: string) => Promise<BrokerSubmission>,
): Promise<ExternalOrderExecutionResult> {
  const intentId = validateIntentId(input.intentId);
  const timestamp = new Date().toISOString();
  const key = storageKey(input.userId, input.provider, intentId);
  const initial: ExternalOrderIntent = {
    id: intentId,
    userId: input.userId,
    provider: input.provider,
    environment: input.environment,
    accountId: input.accountId,
    clientOrderId: clientOrderId(input),
    requestHash: requestHash(input.request),
    request: normalize(input.request) as Record<string, unknown>,
    status: "submitting",
    message: "Order submission has started. No duplicate submission is permitted for this intent.",
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  const claim = await createTradingObjectOnce<ExternalOrderIntent>(INTENT_SCOPE, key, initial);
  if (!claim.created) {
    sameRequest(claim.value, input);
    return { intent: claim.value, replayed: true };
  }

  let submission: BrokerSubmission;
  try {
    submission = await submit(initial.clientOrderId);
  } catch (error: any) {
    submission = {
      outcome: "unknown",
      message: `The broker outcome is unknown after an unexpected submission error: ${error?.message || "unknown error"}. Reconcile before any new order.`,
    };
  }

  const status: ExternalOrderStatus = submission.outcome === "accepted"
    ? "submitted"
    : submission.outcome === "rejected"
      ? "rejected"
      : "unknown";
  const updated: ExternalOrderIntent = {
    ...initial,
    status,
    brokerOrderId: submission.brokerOrderId,
    message: submission.message,
    submittedAt: submission.outcome === "accepted" ? new Date().toISOString() : undefined,
    updatedAt: new Date().toISOString(),
  };
  await writeTradingObject(INTENT_SCOPE, key, updated);
  return { intent: updated, replayed: false };
}

export async function getExternalOrderIntent(
  userId: string,
  provider: ExternalOrderProvider,
  intentId: string,
): Promise<ExternalOrderIntent | null> {
  const stored = await readTradingObject<ExternalOrderIntent>(
    INTENT_SCOPE,
    storageKey(userId, provider, validateIntentId(intentId)),
  );
  return stored?.userId === userId && stored.provider === provider ? stored : null;
}

export async function listExternalOrderIntents(
  userId: string,
  provider?: ExternalOrderProvider,
): Promise<ExternalOrderIntent[]> {
  const rows = await listTradingObjects<ExternalOrderIntent>(
    INTENT_SCOPE,
    `${userId}:${provider || ""}`,
  );
  return rows
    .map((row) => row.data)
    .filter((intent) => intent.userId === userId && (!provider || intent.provider === provider))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function linkExternalOrderTrade(
  userId: string,
  provider: ExternalOrderProvider,
  intentId: string,
  tradeId: string,
): Promise<ExternalOrderIntent | null> {
  const existing = await getExternalOrderIntent(userId, provider, intentId);
  if (!existing) return null;
  if (existing.tradeId && existing.tradeId !== tradeId) {
    throw new ExternalOrderConflictError("This order intent is already linked to a different internal trade.");
  }
  const updated = { ...existing, tradeId, updatedAt: new Date().toISOString() };
  await writeTradingObject(INTENT_SCOPE, storageKey(userId, provider, intentId), updated);
  return updated;
}

/**
 * Creates the secondary TradingStore record once per accepted intent. A
 * separate atomic link claim prevents concurrent app instances from both
 * writing a journal/trade record. If a process stops mid-write, a later call
 * recovers by finding the trade's durable externalOrderIntentId.
 */
export async function ensureExternalOrderTrade(
  userId: string,
  provider: ExternalOrderProvider,
  intentId: string,
  createTrade: () => Promise<PaperTrade>,
): Promise<{ trade: PaperTrade | null; pending: boolean }> {
  const intent = await getExternalOrderIntent(userId, provider, intentId);
  if (!intent) throw new ExternalOrderConflictError("The external order intent does not exist for this owner and provider.");
  if (!["submitted", "partially_filled", "filled"].includes(intent.status)) {
    throw new ExternalOrderConflictError("Only a broker-accepted order intent can be linked to an internal trade.");
  }
  const trades = await TradingStore.listPaperTrades(userId);
  if (intent.tradeId) {
    const linked = trades.find((trade) => trade.id === intent.tradeId) || null;
    if (!linked) throw new ExternalOrderConflictError("The intent references an internal trade that no longer exists. Manual reconciliation is required.");
    return { trade: linked, pending: false };
  }
  const existing = trades.find((trade) => trade.externalOrderIntentId === intentId);
  if (existing) {
    await linkExternalOrderTrade(userId, provider, intentId, existing.id);
    return { trade: existing, pending: false };
  }

  const key = storageKey(userId, provider, intentId);
  const claim = await createTradingObjectOnce<{ tradeId?: string }>(TRADE_LINK_SCOPE, key, {});
  if (!claim.created) {
    if (!claim.value.tradeId) return { trade: null, pending: true };
    const linked = (await TradingStore.listPaperTrades(userId)).find((trade) => trade.id === claim.value.tradeId) || null;
    if (!linked) throw new ExternalOrderConflictError("The order's trade link references a missing trade. Manual reconciliation is required.");
    await linkExternalOrderTrade(userId, provider, intentId, linked.id);
    return { trade: linked, pending: false };
  }

  const trade = await createTrade();
  await writeTradingObject(TRADE_LINK_SCOPE, key, { tradeId: trade.id });
  await linkExternalOrderTrade(userId, provider, intentId, trade.id);
  return { trade, pending: false };
}

function rawOrderIdentifiers(order: any): string[] {
  return [
    order?.id,
    order?.orderId,
    order?.order_id,
    order?.clientOrderId,
    order?.client_order_id,
    order?.clOrdId,
  ].filter((value) => value !== undefined && value !== null && String(value)).map(String);
}

function rawBrokerOrderId(order: any): string | undefined {
  const value = order?.orderId ?? order?.order_id ?? order?.id;
  return value !== undefined && value !== null && String(value) ? String(value) : undefined;
}

function rawStatus(order: any): string {
  return String(order?.ordStatus ?? order?.status ?? order?.orderStatus ?? order?.order_status ?? order?.state ?? "");
}

export function normalizeBrokerOrderStatus(value: unknown): ExternalOrderStatus | null {
  const status = String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["filled", "executed", "completed", "complete"].includes(status)) return "filled";
  if (["partially_filled", "partial_fill", "partiallyfilled", "partial"].includes(status)) return "partially_filled";
  if (["cancelled", "canceled", "expired", "done_for_day"].includes(status)) return "cancelled";
  if (["rejected", "inactive", "failed", "failure"].includes(status)) return "rejected";
  if (["new", "accepted", "open", "working", "active", "pending", "pending_new", "submitted", "queued"].includes(status)) return "submitted";
  return null;
}

function matchesIntent(order: any, intent: ExternalOrderIntent): boolean {
  const identifiers = rawOrderIdentifiers(order);
  return identifiers.includes(intent.clientOrderId) || Boolean(intent.brokerOrderId && identifiers.includes(intent.brokerOrderId));
}

/**
 * Reconciles only exact broker/client identifiers. No symbol, quantity, or
 * timestamp fuzzy matching: a coincidentally similar manual order must never
 * be used to clear an ambiguous ZILLION submission.
 */
export async function reconcileExternalOrderIntents(
  userId: string,
  provider: ExternalOrderProvider,
  brokerOrders: unknown[],
): Promise<ExternalOrderReconciliationReport> {
  const reconciledAt = new Date().toISOString();
  const intents = await listExternalOrderIntents(userId, provider);
  const items: ExternalOrderReconciliationItem[] = [];

  for (const existing of intents) {
    if (!ACTIVE_STATUSES.has(existing.status)) continue;
    const matchedOrder = brokerOrders.find((order) => matchesIntent(order, existing));
    let nextStatus = existing.status;
    let issue: ExternalOrderReconciliationItem["issue"];
    let brokerOrderId = existing.brokerOrderId;
    let message = existing.message;

    if (!matchedOrder) {
      issue = "broker_order_not_found";
      message = "No exact broker order matched this intent. Its outcome remains unresolved; do not submit a replacement automatically.";
    } else {
      brokerOrderId = rawBrokerOrderId(matchedOrder) || existing.brokerOrderId;
      const normalized = normalizeBrokerOrderStatus(rawStatus(matchedOrder));
      if (!normalized) {
        issue = "unrecognized_broker_status";
        message = `The broker returned an unrecognized order status (${rawStatus(matchedOrder) || "missing"}). Manual review is required.`;
      } else {
        nextStatus = normalized;
        message = `Broker reconciliation confirmed ${normalized.replace(/_/g, " ")} for ${existing.clientOrderId}.`;
      }
    }

    const changed = nextStatus !== existing.status ||
      brokerOrderId !== existing.brokerOrderId ||
      issue !== existing.reconciliationIssue;
    const updated: ExternalOrderIntent = {
      ...existing,
      status: nextStatus,
      brokerOrderId,
      reconciliationIssue: issue,
      message,
      lastReconciledAt: reconciledAt,
      updatedAt: changed ? reconciledAt : existing.updatedAt,
    };
    if (changed || existing.lastReconciledAt !== reconciledAt) {
      await writeTradingObject(
        INTENT_SCOPE,
        storageKey(userId, provider, existing.id),
        updated,
      );
    }
    if (updated.tradeId && (nextStatus !== existing.status || brokerOrderId !== existing.brokerOrderId)) {
      await TradingStore.updateExternalOrderState({
        userId,
        intentId: updated.id,
        externalOrderId: brokerOrderId,
        externalOrderStatus: nextStatus,
        externalNote: message,
      });
    }
    items.push({
      intentId: existing.id,
      clientOrderId: existing.clientOrderId,
      brokerOrderId,
      previousStatus: existing.status,
      status: nextStatus,
      matched: Boolean(matchedOrder),
      changed,
      issue,
    });
  }

  return {
    userId,
    provider,
    reconciledAt,
    examined: items.length,
    updated: items.filter((item) => item.changed).length,
    attentionRequired: items.filter((item) => item.issue || item.status === "unknown" || item.status === "submitting").length,
    items,
  };
}
