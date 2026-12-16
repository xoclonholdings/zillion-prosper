import { createHash } from "crypto";

import { decryptSecret, encryptSecret } from "../../services/security/SecretEncryption";
import { listTradingObjects, readTradingObject, writeTradingObject } from "./tradingPersistence";

/** Tradovate REST execution bridge. Demo and live credentials/tokens stay separate. */
const CRED_SCOPE = "tradovate-credentials";
const SECRET_FIELDS = ["username", "password", "cid", "sec"] as const;

export type TradovateEnvironment = "demo" | "live";

export interface TradovateCredentials {
  environment: TradovateEnvironment;
  username: string;
  password: string;
  appId: string;
  appVersion: string;
  cid: string;
  sec: string;
  deviceId: string;
}

const REQUIRED: (keyof TradovateCredentials)[] = [
  "username",
  "password",
  "appId",
  "cid",
  "sec",
];

function baseUrl(env: TradovateEnvironment): string {
  return env === "live"
    ? "https://live.tradovateapi.com/v1"
    : "https://demo.tradovateapi.com/v1";
}

function secretContext(userId: string, field: string): string {
  return `${CRED_SCOPE}/${userId}/${field}`;
}

function decryptCredentials(
  userId: string,
  stored: Partial<TradovateCredentials> | null,
): Partial<TradovateCredentials> {
  const decrypted: Partial<TradovateCredentials> = { ...(stored || {}) };
  for (const field of SECRET_FIELDS) {
    const value = stored?.[field];
    if (typeof value === "string" && value) {
      decrypted[field] = decryptSecret(value, secretContext(userId, field));
    }
  }
  return decrypted;
}

function encryptCredentials(
  userId: string,
  credentials: Partial<TradovateCredentials>,
): Partial<TradovateCredentials> {
  const encrypted: Partial<TradovateCredentials> = { ...credentials };
  for (const field of SECRET_FIELDS) {
    const value = credentials[field];
    if (typeof value === "string" && value) {
      encrypted[field] = encryptSecret(value, secretContext(userId, field));
    }
  }
  return encrypted;
}

async function loadCreds(userId: string): Promise<Partial<TradovateCredentials>> {
  const stored = await readTradingObject<Partial<TradovateCredentials>>(CRED_SCOPE, userId);
  return decryptCredentials(userId, stored);
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function clearTokenCache(userId: string): void {
  for (const key of tokenCache.keys()) {
    if (key.startsWith(`${userId}:`)) tokenCache.delete(key);
  }
}

export async function saveTradovateCredentials(
  userId: string,
  patch: Partial<TradovateCredentials>,
): Promise<void> {
  const current = await loadCreds(userId);
  const next: Partial<TradovateCredentials> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (typeof v === "string" && v.trim()) (next as any)[k] = v.trim();
  }
  if (patch.environment === "demo" || patch.environment === "live") next.environment = patch.environment;
  if (!next.appVersion) next.appVersion = "1.0";
  if (!next.deviceId) next.deviceId = `zar-${userId}`.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64);
  await writeTradingObject(CRED_SCOPE, userId, encryptCredentials(userId, next));
  clearTokenCache(userId);
}

/** Encrypts legacy plaintext Tradovate credentials without logging their values. */
export async function migrateStoredTradovateCredentials(): Promise<number> {
  const rows = await listTradingObjects<Partial<TradovateCredentials>>(CRED_SCOPE);
  let migrated = 0;
  for (const row of rows) {
    const encrypted = encryptCredentials(row.key, row.data);
    if (JSON.stringify(encrypted) === JSON.stringify(row.data)) continue;
    await writeTradingObject(CRED_SCOPE, row.key, encrypted);
    migrated += 1;
  }
  return migrated;
}

function completeness(creds: Partial<TradovateCredentials>): { complete: boolean; missing: string[] } {
  const missing = REQUIRED.filter((k) => !String(creds[k] || "").trim());
  return { complete: missing.length === 0, missing };
}

function tokenCacheKey(userId: string, env: TradovateEnvironment, creds: Partial<TradovateCredentials>): string {
  const fingerprint = createHash("sha256").update(JSON.stringify({
    environment: env,
    username: creds.username,
    password: creds.password,
    appId: creds.appId,
    appVersion: creds.appVersion,
    cid: creds.cid,
    sec: creds.sec,
    deviceId: creds.deviceId,
  })).digest("hex");
  return `${userId}:${env}:${fingerprint}`;
}

async function getAccessToken(
  userId: string,
  expectedEnvironment?: TradovateEnvironment,
): Promise<{ token: string; env: TradovateEnvironment } | { error: string }> {
  const creds = await loadCreds(userId);
  const env: TradovateEnvironment = creds.environment === "live" ? "live" : "demo";
  if (expectedEnvironment && env !== expectedEnvironment) {
    return { error: `Refused: this operation requires Tradovate ${expectedEnvironment}, but the saved connection is ${env}.` };
  }
  const { complete, missing } = completeness(creds);
  if (!complete) return { error: `Missing Tradovate credentials: ${missing.join(", ")}.` };

  const cacheKey = tokenCacheKey(userId, env, creds);
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 30_000) return { token: cached.token, env };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(`${baseUrl(env)}/auth/accessTokenRequest`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: creds.username,
        password: creds.password,
        appId: creds.appId,
        appVersion: creds.appVersion || "1.0",
        cid: creds.cid,
        sec: creds.sec,
        deviceId: creds.deviceId || `zar-${userId}`,
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (body?.accessToken) {
      const expiresAt = body.expirationTime ? new Date(body.expirationTime).getTime() : Date.now() + 60 * 60_000;
      tokenCache.set(cacheKey, { token: body.accessToken, expiresAt });
      return { token: body.accessToken, env };
    }
    if (body?.["p-ticket"]) {
      return { error: "Tradovate returned a captcha/penalty challenge — wait and try again." };
    }
    return { error: `Tradovate authentication failed (HTTP ${res.status}). No broker response body was retained.` };
  } catch (err: any) {
    return { error: `Could not reach Tradovate: ${err?.message || "request failed"}.` };
  } finally {
    clearTimeout(timer);
  }
}

async function authed<T>(
  userId: string,
  path: string,
  init?: RequestInit,
  expectedEnvironment?: TradovateEnvironment,
): Promise<{ data: T } | { error: string; outcome: "rejected" | "unknown" }> {
  const auth = await getAccessToken(userId, expectedEnvironment);
  if ("error" in auth) return { error: auth.error, outcome: "rejected" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(`${baseUrl(auth.env)}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        ...(init?.headers || {}),
      },
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        error: `Tradovate HTTP ${res.status}. No broker response body was retained.`,
        outcome: res.status === 408 || res.status === 409 || res.status >= 500 ? "unknown" : "rejected",
      };
    }
    return { data: data as T };
  } catch (err: any) {
    return { error: `Tradovate request failed: ${err?.message || "unknown"}.`, outcome: "unknown" };
  } finally {
    clearTimeout(timer);
  }
}

export interface TradovateStatus {
  configured: boolean;
  environment: TradovateEnvironment;
  missing: string[];
  connected: boolean;
  accounts: Array<{ id: number; name: string; type: string }>;
  note: string;
}

export async function getTradovateStatus(
  userId: string,
  expectedEnvironment?: TradovateEnvironment,
): Promise<TradovateStatus> {
  const creds = await loadCreds(userId);
  const environment: TradovateEnvironment = creds.environment === "live" ? "live" : "demo";
  const { complete, missing } = completeness(creds);
  if (expectedEnvironment && environment !== expectedEnvironment) {
    return {
      configured: complete,
      environment,
      missing,
      connected: false,
      accounts: [],
      note: `Refused: certification requires Tradovate ${expectedEnvironment}, but the saved connection is ${environment}.`,
    };
  }
  if (!complete) {
    return {
      configured: false,
      environment,
      missing,
      connected: false,
      accounts: [],
      note: "Add your Tradovate API credentials to connect.",
    };
  }
  const accounts = await authed<any[]>(userId, "/account/list", undefined, expectedEnvironment);
  if ("error" in accounts) {
    return { configured: true, environment, missing: [], connected: false, accounts: [], note: accounts.error };
  }
  const list = Array.isArray(accounts.data)
    ? accounts.data.map((a: any) => ({ id: a.id, name: a.name, type: a.accountType || a.legalStatus || "account" }))
    : [];
  return {
    configured: true,
    environment,
    missing: [],
    connected: true,
    accounts: list,
    note: `Connected to Tradovate ${environment}. ${list.length} account(s) returned by the broker.`,
  };
}

export interface PlaceOrderInput {
  accountId: number;
  accountSpec: string;
  action: "Buy" | "Sell";
  symbol: string;
  orderQty: number;
  orderType: "Market" | "Limit";
  price?: number;
  /** Reconciliation label only; Tradovate does not deduplicate repeated IDs. */
  clientOrderId?: string;
}

function ambiguousBusinessFailure(data: any): boolean {
  return /request timeout|internal server error|riskchecktimeout/i.test(
    `${data?.failureReason || ""} ${data?.failureText || ""}`,
  );
}

function businessFailureCode(data: any): string {
  const code = String(data?.failureReason || "UnknownReason");
  return /^[a-zA-Z0-9_-]{1,80}$/.test(code) ? code : "UnknownReason";
}

export async function placeTradovateOrder(
  userId: string,
  input: PlaceOrderInput,
  expectedEnvironment?: TradovateEnvironment,
): Promise<{ orderId: number; outcome: "accepted" } | { error: string; outcome: "rejected" | "unknown" }> {
  if (!Number.isSafeInteger(input.accountId) || input.accountId <= 0 || !input.accountSpec.trim()) {
    return { error: "A valid Tradovate account ID and account specification are required.", outcome: "rejected" };
  }
  if (!Number.isInteger(input.orderQty) || input.orderQty <= 0) {
    return { error: "Tradovate order quantity must be a positive whole number.", outcome: "rejected" };
  }
  if (input.orderType === "Limit" && (!Number.isFinite(input.price) || Number(input.price) <= 0)) {
    return { error: "A positive finite price is required for a Tradovate limit order.", outcome: "rejected" };
  }
  const payload: Record<string, unknown> = {
    accountId: input.accountId,
    accountSpec: input.accountSpec,
    action: input.action,
    symbol: input.symbol,
    orderQty: input.orderQty,
    orderType: input.orderType,
    isAutomated: true,
  };
  if (input.orderType === "Limit") payload.price = input.price;
  if (input.clientOrderId) payload.clOrdId = input.clientOrderId;

  const result = await authed<any>(userId, "/order/placeorder", {
    method: "POST",
    body: JSON.stringify(payload),
  }, expectedEnvironment);
  if ("error" in result) return { error: result.error, outcome: result.outcome };
  if (Number.isSafeInteger(result.data?.orderId) && result.data.orderId > 0) {
    return { orderId: result.data.orderId, outcome: "accepted" };
  }
  if (result.data?.failureReason) {
    return {
      error: `${businessFailureCode(result.data)}: Tradovate did not accept the order. No broker response body was retained.`,
      outcome: ambiguousBusinessFailure(result.data) ? "unknown" : "rejected",
    };
  }
  return {
    error: "Tradovate returned success without an order id. The outcome is unknown; reconcile before any retry.",
    outcome: "unknown",
  };
}

/** Broker order records used for exact-id reconciliation, never fuzzy retry decisions. */
export async function listTradovateOrders(
  userId: string,
  expectedEnvironment?: TradovateEnvironment,
): Promise<{ connected: boolean; orders: unknown[]; note: string }> {
  const result = await authed<any[]>(userId, "/order/list", undefined, expectedEnvironment);
  if ("error" in result) return { connected: false, orders: [], note: result.error };
  return {
    connected: true,
    orders: Array.isArray(result.data) ? result.data : [],
    note: `Tradovate returned ${Array.isArray(result.data) ? result.data.length : 0} order(s).`,
  };
}

export async function getTradovateOrder(
  userId: string,
  orderId: number,
  expectedEnvironment?: TradovateEnvironment,
): Promise<{ connected: boolean; order: unknown | null; note: string }> {
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    return { connected: false, order: null, note: "A positive numeric Tradovate order ID is required." };
  }
  const result = await authed<any>(userId, `/order/item?id=${orderId}`, undefined, expectedEnvironment);
  if ("error" in result) return { connected: false, order: null, note: result.error };
  if (result.data?.id !== orderId) {
    return { connected: true, order: null, note: "Tradovate returned no exact numeric order-ID match." };
  }
  return { connected: true, order: result.data, note: "Tradovate returned the exact order." };
}

/** A command acknowledgment is not proof of cancellation; query order/item next. */
export async function cancelTradovateOrder(
  userId: string,
  orderId: number,
  expectedEnvironment?: TradovateEnvironment,
): Promise<{ commandId: number; outcome: "accepted" } | { error: string; outcome: "rejected" | "unknown" }> {
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    return { error: "A positive numeric Tradovate order ID is required for cancellation.", outcome: "rejected" };
  }
  const result = await authed<any>(userId, "/order/cancelorder", {
    method: "POST",
    body: JSON.stringify({ orderId }),
  }, expectedEnvironment);
  if ("error" in result) return { error: result.error, outcome: result.outcome };
  if (result.data?.failureReason && result.data.failureReason !== "Success") {
    return {
      error: `${businessFailureCode(result.data)}: cancellation was not confirmed. No broker response body was retained.`,
      outcome: ambiguousBusinessFailure(result.data) ? "unknown" : "rejected",
    };
  }
  if (Number.isSafeInteger(result.data?.commandId) && result.data.commandId > 0) {
    return { commandId: result.data.commandId, outcome: "accepted" };
  }
  return {
    error: "Tradovate returned no cancel-command acknowledgment. Query the exact order; do not assume it is canceled.",
    outcome: "unknown",
  };
}

/** Credential presence for other engines (broker-connected checks). */
export async function tradovateConfigured(userId: string): Promise<{ configured: boolean; environment: TradovateEnvironment }> {
  const creds = await loadCreds(userId);
  const environment: TradovateEnvironment = creds.environment === "live" ? "live" : "demo";
  return { configured: completeness(creds).complete, environment };
}
