import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearMarketDataKey,
  marketDataKeyStatus,
  resolveMarketDataKey,
  saveMarketDataKeys,
} from "./MarketDataKeysStore";
import { readTradingObject, writeTradingObject } from "./tradingPersistence";

const scope = "config";
const key = "market-data-keys";

describe("market-data credential encryption", () => {
  beforeEach(async () => {
    process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY = "test-market-data-key-with-at-least-32-characters";
    await writeTradingObject(scope, key, {});
  });

  afterEach(async () => {
    await writeTradingObject(scope, key, {});
    delete process.env.ZILLION_CREDENTIAL_ENCRYPTION_KEY;
  });

  it("stores only ciphertext while resolving the original vendor key", async () => {
    await saveMarketDataKeys({ finnhub: "finnhub-secret-value" });
    const stored = await readTradingObject<Record<string, string>>(scope, key);
    expect(stored?.finnhub).toMatch(/^zsec1\./);
    expect(stored?.finnhub).not.toContain("finnhub-secret-value");
    await expect(resolveMarketDataKey("finnhub")).resolves.toBe("finnhub-secret-value");
    expect((await marketDataKeyStatus()).find((item) => item.vendor === "finnhub")?.source).toBe("saved");
  });

  it("clears one vendor without exposing or removing the others", async () => {
    await saveMarketDataKeys({ finnhub: "first-secret", twelvedata: "second-secret" });
    await clearMarketDataKey("finnhub");
    await expect(resolveMarketDataKey("finnhub")).resolves.toBeUndefined();
    await expect(resolveMarketDataKey("twelvedata")).resolves.toBe("second-secret");
  });
});
