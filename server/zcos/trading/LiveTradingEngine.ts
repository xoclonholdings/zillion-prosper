import type {
  LiveTradingConfig,
  LiveTradingState,
} from "../../../shared/trading-training-types";

import { readTradingObject, writeTradingObject } from "./tradingPersistence";
import { getQualificationReport } from "./QualificationEngine";
import { TradingStore } from "./TradingStore";
import { tradovateConfigured } from "./TradovateBridge";
import { getWebullStatus } from "./WebullAuth";
import { loadProgression } from "../../services/TradingProgressionStore";
import { isLiveTradingCertified, LIVE_TRADING_CERTIFICATION } from "./LiveCertification";

/**
 * Stage 7 — Live trading (governed).
 *
 * The engine owns the technical gates, but the user should only be asked
 * for the next thing they can actually do. Internal certification remains
 * fail-closed and is deliberately ordered after user-actionable requirements.
 */

const CONFIG_SCOPE = "live-config";

export const DEFAULT_LIVE_CONFIG: LiveTradingConfig = {
  maxRiskPerTrade: 100,
  maxDailyLoss: 1000,
  maxTotalDrawdown: 2000,
  killSwitchArmed: false,
};

async function loadConfig(userId: string): Promise<LiveTradingConfig> {
  const stored = await readTradingObject<LiveTradingConfig>(CONFIG_SCOPE, userId);
  return { ...DEFAULT_LIVE_CONFIG, ...(stored || {}) };
}

function validLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export async function saveLiveConfig(
  userId: string,
  patch: Partial<LiveTradingConfig>,
): Promise<LiveTradingConfig> {
  for (const key of ["maxRiskPerTrade", "maxDailyLoss", "maxTotalDrawdown"] as const) {
    if (patch[key] !== undefined && !validLimit(patch[key])) {
      throw new Error(`${key} must be a finite number greater than zero.`);
    }
  }
  if (patch.killSwitchArmed !== undefined && typeof patch.killSwitchArmed !== "boolean") {
    throw new Error("killSwitchArmed must be a boolean.");
  }
  const next = { ...(await loadConfig(userId)), ...patch };
  await writeTradingObject(CONFIG_SCOPE, userId, next);
  return next;
}

export async function setKillSwitch(userId: string, armed: boolean): Promise<LiveTradingState> {
  await saveLiveConfig(userId, { killSwitchArmed: armed });
  return getLiveState(userId);
}

export interface LiveRiskSnapshot {
  proposedRisk: number;
  openRisk: number;
  todayRealizedPnl: number;
  maximumDrawdown: number;
  remainingDailyLossCapacity: number;
  remainingDrawdownCapacity: number;
}

export interface LiveRiskAuthorization {
  authorized: boolean;
  blockers: string[];
  snapshot: LiveRiskSnapshot;
}

function roundMoney(value: number): number {
  return Number(value.toFixed(4));
}

/**
 * Enforces live numeric limits using ZILLION's recorded live fills and open
 * risk. External/manual broker activity is not silently treated as known;
 * production certification must also reconcile the broker account itself.
 */
export async function authorizeLiveOrderRisk(
  userId: string,
  riskAmount: number,
  now = new Date(),
): Promise<LiveRiskAuthorization> {
  const config = await loadConfig(userId);
  const trades = await TradingStore.listPaperTrades(userId);
  const liveTrades = trades.filter(
    (trade) => trade.executionEnvironment === "live" || trade.executionMode === "live",
  );
  const closed = liveTrades
    .filter((trade) => trade.status === "closed")
    .sort((a, b) => (a.closedAt || a.updatedAt).localeCompare(b.closedAt || b.updatedAt));
  const openRisk = liveTrades
    .filter((trade) => trade.status === "open")
    .reduce((sum, trade) => sum + (validLimit(trade.riskAmount) ? trade.riskAmount : 0), 0);

  const utcDayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const nextUtcDay = utcDayStart + 86_400_000;
  const todayRealizedPnl = closed
    .filter((trade) => {
      const timestamp = Date.parse(trade.closedAt || trade.updatedAt);
      return Number.isFinite(timestamp) && timestamp >= utcDayStart && timestamp < nextUtcDay;
    })
    .reduce((sum, trade) => sum + (trade.realizedPnl || 0), 0);

  let equity = 0;
  let peak = 0;
  let maximumDrawdown = 0;
  for (const trade of closed) {
    equity += trade.realizedPnl || 0;
    peak = Math.max(peak, equity);
    maximumDrawdown = Math.max(maximumDrawdown, peak - equity);
  }

  const proposedRisk = typeof riskAmount === "number" && Number.isFinite(riskAmount) ? riskAmount : 0;
  const todayLoss = Math.max(0, -todayRealizedPnl);
  const remainingDailyLossCapacity = validLimit(config.maxDailyLoss)
    ? Math.max(0, config.maxDailyLoss - todayLoss)
    : 0;
  const remainingDrawdownCapacity = validLimit(config.maxTotalDrawdown)
    ? Math.max(0, config.maxTotalDrawdown - maximumDrawdown)
    : 0;
  const blockers: string[] = [];

  if (!validLimit(riskAmount)) blockers.push("A finite live risk amount greater than zero is required.");
  for (const key of ["maxRiskPerTrade", "maxDailyLoss", "maxTotalDrawdown"] as const) {
    if (!validLimit(config[key])) blockers.push(`${key} must be configured as a finite number greater than zero.`);
  }
  if (validLimit(config.maxRiskPerTrade) && proposedRisk > config.maxRiskPerTrade) {
    blockers.push(`Live risk $${roundMoney(proposedRisk)} exceeds the $${config.maxRiskPerTrade} per-trade limit.`);
  }
  if (openRisk + proposedRisk > remainingDailyLossCapacity) {
    blockers.push(
      `Open and proposed risk $${roundMoney(openRisk + proposedRisk)} exceeds the remaining daily-loss capacity $${roundMoney(remainingDailyLossCapacity)}.`,
    );
  }
  if (openRisk + proposedRisk > remainingDrawdownCapacity) {
    blockers.push(
      `Open and proposed risk $${roundMoney(openRisk + proposedRisk)} exceeds the remaining drawdown capacity $${roundMoney(remainingDrawdownCapacity)}.`,
    );
  }

  return {
    authorized: blockers.length === 0,
    blockers,
    snapshot: {
      proposedRisk: roundMoney(proposedRisk),
      openRisk: roundMoney(openRisk),
      todayRealizedPnl: roundMoney(todayRealizedPnl),
      maximumDrawdown: roundMoney(maximumDrawdown),
      remainingDailyLossCapacity: roundMoney(remainingDailyLossCapacity),
      remainingDrawdownCapacity: roundMoney(remainingDrawdownCapacity),
    },
  };
}

async function broker(userId: string): Promise<{ connected: boolean; label: string }> {
  const tv = await tradovateConfigured(userId).catch(() => ({ configured: false, environment: "demo" as const }));
  if (tv.configured && tv.environment === "live") {
    return { connected: true, label: "Tradovate (live)" };
  }
  const webull = await getWebullStatus(userId).catch(() => null);
  if (webull?.connected && webull.mode === "production") {
    return { connected: true, label: "Webull (production)" };
  }
  return { connected: false, label: "No broker connected" };
}

export async function getLiveState(userId: string): Promise<LiveTradingState> {
  const config = await loadConfig(userId);
  const brokerInfo = await broker(userId);
  const progression = await loadProgression(userId).catch(() => null);
  const qualPassed =
    progression?.assessments?.qualification?.passed ??
    (await getQualificationReport(userId).then((r) => r.ready).catch(() => false));

  const blockers: string[] = [];
  const riskConfigValid =
    validLimit(config.maxRiskPerTrade) &&
    validLimit(config.maxDailyLoss) &&
    validLimit(config.maxTotalDrawdown);

  // User-actionable requirements come first because the Capital UI surfaces
  // only the next blocker. ZAR should ask for something the user can resolve,
  // not expose an internal engineering checklist.
  if (!qualPassed) {
    blockers.push("I need more Simulation evidence before I can responsibly use real money. Keep testing with me in Simulation and I’ll track when we’re ready.");
  }
  if (!brokerInfo.connected) {
    blockers.push("I need a real brokerage account connected before I can place a Live order.");
  }
  if (!config.killSwitchArmed) {
    blockers.push("I need your risk controls turned on before I can place a Live order.");
  }
  if (!riskConfigValid) {
    blockers.push("I need valid positive per-trade, daily-loss, and drawdown limits before I can place a Live order.");
  }
  if (!isLiveTradingCertified()) {
    blockers.push("Live execution still needs the ZILLION production safety gate enabled. I can keep researching and testing setups without risking real money until that system gate is ready.");
  }

  const canExecute =
    isLiveTradingCertified() &&
    qualPassed &&
    brokerInfo.connected &&
    config.killSwitchArmed &&
    riskConfigValid;
  const status: LiveTradingState["status"] = canExecute
    ? "armed"
    : qualPassed && !brokerInfo.connected
      ? "ready_pending_broker"
      : "blocked";

  const summary = canExecute
    ? "Everything I need is ready. I can research a setup and bring you the decision before any real order is sent."
    : status === "ready_pending_broker"
      ? "I’m ready to operate Live once you connect the brokerage account you want me to use."
      : blockers[0] || LIVE_TRADING_CERTIFICATION.message;

  return {
    config,
    brokerConnected: brokerInfo.connected,
    brokerLabel: brokerInfo.label,
    qualificationPassed: qualPassed,
    canExecute,
    status,
    blockers,
    summary,
  };
}
