import type { Express } from "express";

import type { ExternalOrderProvider } from "../../shared/trading-types";
import { isAuthenticated } from "../localAuth";
import {
  listExternalOrderIntents,
  reconcileExternalOrderIntents,
} from "../zcos/trading/ExternalOrderLifecycle";
import { listWebullOrders } from "../zcos/trading/WebullBridge";
import { listTradovateOrders } from "../zcos/trading/TradovateBridge";
import { userIdFrom } from "./trading-route-helpers";

function providerFrom(value: unknown, required = true): ExternalOrderProvider | null {
  const provider = String(value || "").toLowerCase();
  if (provider === "webull" || provider === "tradovate") return provider;
  if (!required && !provider) return null;
  return null;
}

/** Durable external-order intent inspection and exact-id broker reconciliation. */
export function registerTradingExecutionRoutes(app: Express): void {
  app.get("/api/trading/execution/order-intents", isAuthenticated, async (req: any, res) => {
    const rawProvider = String(req.query.provider || "");
    const provider = rawProvider ? providerFrom(rawProvider) : null;
    if (rawProvider && !provider) return res.status(400).json({ error: "Provider must be webull or tradovate." });
    const intents = await listExternalOrderIntents(userIdFrom(req), provider || undefined);
    res.json({ intents });
  });

  app.post("/api/trading/execution/reconcile", isAuthenticated, async (req: any, res) => {
    const provider = providerFrom(req.body?.provider);
    if (!provider) return res.status(400).json({ error: "Provider must be webull or tradovate." });
    const userId = userIdFrom(req);
    const broker = provider === "webull"
      ? await listWebullOrders(userId)
      : await listTradovateOrders(userId);
    if (!broker.connected) {
      return res.status(502).json({
        error: `Reconciliation could not read ${provider} orders: ${broker.note}`,
        reconciliationRequired: true,
      });
    }
    const report = await reconcileExternalOrderIntents(userId, provider, broker.orders);
    res.json({ report, brokerNote: broker.note });
  });
}
