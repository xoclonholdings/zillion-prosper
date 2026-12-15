import { describe, expect, it } from "vitest";

import { backtestOverBars } from "./BacktestEngine";
import { resolveAgainstRange } from "./TradeAutoResolver";
import type { MarketBar } from "./MarketDataService";

function fixtureBars(count = 100): { bars: MarketBar[]; dates: string[] } {
  const bars: MarketBar[] = [];
  const dates: string[] = [];
  for (let index = 0; index < count; index++) {
    const close = 100 + index * 0.25;
    bars.push({ o: close - 0.1, h: close + 0.5, l: close - 0.5, c: close });
    dates.push(new Date(Date.UTC(2024, 0, 1 + index)).toISOString());
  }
  return { bars, dates };
}

describe("Backtest validation diagnostics", () => {
  it("reports chronological holdout, sequential windows, sensitivity, and benchmark context", () => {
    const { bars, dates } = fixtureBars();
    const report = backtestOverBars("TEST", bars, dates, "fixture", {
      asset: "stock",
      riskReward: 3,
      signalThreshold: 40,
      maxHoldBars: 20,
      slippageBps: 5,
      commissionR: 0.02,
    });
    expect(report).not.toBeNull();
    expect(report!.totalTrades).toBeGreaterThan(0);
    expect(report!.validation?.splitMethod).toBe("chronological_70_30");
    expect(report!.validation?.inSample.totalTrades).toBeGreaterThan(0);
    expect(report!.validation?.walkForward).toHaveLength(3);
    expect(report!.validation?.parameterSensitivity).toHaveLength(4);
    expect(report!.validation?.status).toBe("insufficient_sample");
    expect(report!.validation?.buyAndHoldReturnPct).toBeGreaterThan(0);
  });

  it("counts ambiguous bars and resolves them as losses", () => {
    const { bars, dates } = fixtureBars();
    // Leave the warm-up untouched so the first signal has ordinary ATR;
    // subsequent bars touch both sides of the bracket.
    for (let index = 61; index < bars.length; index++) {
      bars[index] = {
        ...bars[index],
        h: bars[index].c + 50,
        l: bars[index].c - 50,
      };
    }
    const report = backtestOverBars("TEST", bars, dates, "fixture", {
      asset: "stock",
      riskReward: 3,
      signalThreshold: 40,
    });
    expect(report).not.toBeNull();
    expect(report!.losses).toBeGreaterThan(0);
    expect(report!.validation?.ambiguousBars).toBeGreaterThan(0);
  });

  it("uses the conservative stop-first rule for long and short brackets", () => {
    expect(resolveAgainstRange("long", 95, 110, 112, 94)).toEqual({ outcome: "loss", exit: 95 });
    expect(resolveAgainstRange("short", 105, 90, 106, 88)).toEqual({ outcome: "loss", exit: 105 });
  });
});
