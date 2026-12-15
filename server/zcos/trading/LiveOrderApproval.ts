import { createHash, randomUUID } from "crypto";

import {
  consumeTradingObjectOnce,
  writeTradingObject,
} from "./tradingPersistence";

const APPROVAL_SCOPE = "live-order-approval";
const DEFAULT_TTL_MS = 120_000;

export interface LiveOrderApproval {
  approvalToken: string;
  expiresAt: string;
}

interface StoredLiveOrderApproval {
  id: string;
  userId: string;
  provider: string;
  orderHash: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
}

export type LiveOrderApprovalResult =
  | { approved: true }
  | { approved: false; error: string };

function normalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Order approval contains a non-finite number.");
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
  throw new Error("Order approval contains an unsupported value.");
}

function hashOrder(payload: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(normalize(payload))).digest("hex");
}

/** Issues a short-lived approval for one exact provider order and risk context. */
export async function createLiveOrderApproval(
  userId: string,
  provider: string,
  payload: Record<string, unknown>,
  now = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
): Promise<LiveOrderApproval> {
  if (!userId.trim()) throw new Error("An authenticated owner is required for order approval.");
  if (!provider.trim()) throw new Error("An execution provider is required for order approval.");
  const approvalToken = randomUUID();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();
  const stored: StoredLiveOrderApproval = {
    id: approvalToken,
    userId,
    provider: provider.trim().toLowerCase(),
    orderHash: hashOrder(payload),
    createdAt,
    expiresAt,
  };
  await writeTradingObject(APPROVAL_SCOPE, approvalToken, stored);
  return { approvalToken, expiresAt };
}

/**
 * Consumes an approval atomically before checking it. A wrong, expired, or
 * replayed submission therefore cannot be retried with the same token.
 */
export async function consumeLiveOrderApproval(
  userId: string,
  provider: string,
  approvalToken: unknown,
  payload: Record<string, unknown>,
  now = Date.now(),
): Promise<LiveOrderApprovalResult> {
  if (typeof approvalToken !== "string" || !approvalToken.trim()) {
    return { approved: false, error: "Explicit approval of the exact order is required." };
  }
  const stored = await consumeTradingObjectOnce<StoredLiveOrderApproval>(
    APPROVAL_SCOPE,
    approvalToken.trim(),
    new Date(now).toISOString(),
  );
  if (!stored) {
    return { approved: false, error: "This order approval is invalid or has already been used. Prepare a new order." };
  }
  if (stored.userId !== userId || stored.provider !== provider.trim().toLowerCase()) {
    return { approved: false, error: "This order approval does not belong to the current owner and provider." };
  }
  if (Date.parse(stored.expiresAt) <= now) {
    return { approved: false, error: "This order approval has expired. Review and approve a fresh order." };
  }
  if (stored.orderHash !== hashOrder(payload)) {
    return { approved: false, error: "The order changed after approval. Review and approve the updated order." };
  }
  return { approved: true };
}
