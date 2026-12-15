import { randomUUID } from "crypto";
import { describe, expect, it } from "vitest";

import {
  authorizeLiveOrderRisk,
  saveLiveConfig,
} from "./LiveTradingEngine";
import { TradingStore } from "./TradingStore";
import type { PaperTrade } from "../../../shared/trading-types";

function testUserId(): string {
  return `test-live-risk-${randomUUID()}`;
}

async function openTrade(
  userId: string,
  riskAmount: number,
  environment: PaperTrade["executionEnvironment"] = "live",
) {
  return TradingStore.openPaperTrade({
    userId,
    market: "US",
    assetClass: "stock",
    symbol: "AAPL",
    direction: "long",
    entry: 100,
    stop: 90,
    target: 130,
    size: 1,
    riskAmount,
    entryReason: "Live risk regression test",
    screenshots: [],
    lessonsLearned: [],
    ruleViolations: [],
    executionMode: environment === "live" ? "live" : environment === "external_paper" ? "external_paper" : "internal",
    executionEnvironment: environment,
  });
}

describe("Live numeric risk controls", () => {
  it("accepts risk within all configured limits", async () => {
    const userId = testUserId();
    const result = await authorizeLiveOrderRisk(userId, 100);
    expect(result.authorized).toBe(true);
    expect(result.snapshot.remainingDailyLossCapacity).toBe(1000);
  });

  it("rejects per-trade excess and invalid risk amounts", async () => {
    const userId = testUserId();
    const excessive = await authorizeLiveOrderRisk(userId, 100.01);
    expect(excessive.authorized).toBe(false);
    expect(excessive.blockers.join(" ")).toMatch(/per-trade limit/i);
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect((await authorizeLiveOrderRisk(userId, invalid)).authorized).toBe(false);
    }
  });

  it("counts existing open live risk against daily capacity", async () => {
    const userId = testUserId();
    await saveLiveConfig(userId, {
      maxRiskPerTrade: 100,
      maxDailyLoss: 150,
      maxTotalDrawdown: 1000,
    });
    await openTrade(userId, 100);
    expect((await authorizeLiveOrderRisk(userId, 50)).authorized).toBe(true);
    const rejected = await authorizeLiveOrderRisk(userId, 50.01);
    expect(rejected.authorized).toBe(false);
    expect(rejected.blockers.join(" ")).toMatch(/daily-loss capacity/i);
  });

  it("blocks new risk after the recorded daily live loss limit is reached", async () => {
    const userId = testUserId();
    await saveLiveConfig(userId, {
      maxRiskPerTrade: 100,
      maxDailyLoss: 10,
      maxTotalDrawdown: 1000,
    });
    const opened = await openTrade(userId, 10);
    await TradingStore.closePaperTrade({ id: opened.id, userId, exitPrice: 90 });
    const result = await authorizeLiveOrderRisk(userId, 1);
    expect(result.authorized).toBe(false);
    expect(result.snapshot.todayRealizedPnl).toBe(-10);
    expect(result.blockers.join(" ")).toMatch(/daily-loss capacity/i);
  });

  it("blocks new risk after the recorded live drawdown limit is reached", async () => {
    const userId = testUserId();
    await saveLiveConfig(userId, {
      maxRiskPerTrade: 100,
      maxDailyLoss: 1000,
      maxTotalDrawdown: 10,
    });
    const opened = await openTrade(userId, 10);
    await TradingStore.closePaperTrade({ id: opened.id, userId, exitPrice: 90 });
    const result = await authorizeLiveOrderRisk(userId, 1);
    expect(result.authorized).toBe(false);
    expect(result.snapshot.maximumDrawdown).toBe(10);
    expect(result.blockers.join(" ")).toMatch(/drawdown capacity/i);
  });

  it("does not count simulation risk as live account exposure", async () => {
    const userId = testUserId();
    await openTrade(userId, 500, "simulation");
    expect((await authorizeLiveOrderRisk(userId, 100)).authorized).toBe(true);
  });

  it("rejects invalid live limit configuration", async () => {
    const userId = testUserId();
    await expect(saveLiveConfig(userId, { maxDailyLoss: 0 })).rejects.toThrow(/greater than zero/i);
    await expect(saveLiveConfig(userId, { maxRiskPerTrade: Number.NaN })).rejects.toThrow(/finite/i);
  });
});
