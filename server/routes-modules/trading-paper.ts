import type { Express } from "express";

import { isAuthenticated } from "../localAuth";
import type {
  AuthorizationDecision,
  PaperTradeStatus,
  PaperTradingGovernanceSettings,
} from "../../shared/trading-types";
import { authorizePaperTrade, governanceReview } from "../zcos/trading/TradingGovernanceEngine";
import { TradingStore } from "../zcos/trading/TradingStore";
import { resolveOpenPaperTrades } from "../zcos/trading/TradeAutoResolver";
import { placeWebullCloseOrder } from "../zcos/trading/WebullBridge";
import {
  executeExternalOrder,
  linkExternalOrderTrade,
  ExternalOrderConflictError,
} from "../zcos/trading/ExternalOrderLifecycle";
import { classifyGovernanceError } from "../services/ErrorContract";
import { zarErrorMessage } from "../../shared/error-contract";
import {
  userIdFrom,
  toNumber,
  toArray,
  toGovernanceMode,
  toManagementStyle,
  requireFields,
  findUserThesis,
  type PaperGovernanceSettingsPatch,
} from "./trading-route-helpers";

/** Paper-trade lifecycle (authorize/open/resolve/close) and governance settings. */
export function registerTradingPaperRoutes(app: Express): void {
  app.get("/api/trading/paper-trades", isAuthenticated, async (req: any, res) => {
    const status = req.query.status ? (String(req.query.status) as PaperTradeStatus) : undefined;
    const trades = await TradingStore.listPaperTrades(userIdFrom(req), status);
    res.json({ trades });
  });

  app.post("/api/trading/paper-trades/authorize", isAuthenticated, async (req: any, res) => {
    const missing = requireFields(req.body || {}, [
      "market",
      "assetClass",
      "symbol",
      "direction",
      "entry",
      "stop",
      "target",
      "size",
      "riskAmount",
      "entryReason",
    ]);
    if (missing) return res.status(400).json({ error: `${missing} is required` });

    const thesis = await findUserThesis(userIdFrom(req), req.body.thesisId);
    const authorization = await authorizePaperTrade({
      userId: userIdFrom(req),
      thesis,
      market: String(req.body.market),
      assetClass: req.body.assetClass,
      symbol: String(req.body.symbol),
      direction: req.body.direction,
      timeframe: req.body.timeframe,
      setupName: req.body.setupName,
      entry: toNumber(req.body.entry),
      stop: toNumber(req.body.stop),
      target: toNumber(req.body.target),
      size: toNumber(req.body.size),
      riskAmount: toNumber(req.body.riskAmount),
      entryReason: String(req.body.entryReason),
      session: req.body.session ? String(req.body.session) : undefined,
      newsContext: req.body.newsContext ? String(req.body.newsContext) : undefined,
      correlationNotes: req.body.correlationNotes ? String(req.body.correlationNotes) : undefined,
    });
    res.json(authorization);
  });

  app.post("/api/trading/paper-trades", isAuthenticated, async (req: any, res) => {
    const missing = requireFields(req.body || {}, [
      "market",
      "assetClass",
      "symbol",
      "direction",
      "entry",
      "stop",
      "target",
      "size",
      "riskAmount",
      "entryReason",
    ]);
    if (missing) return res.status(400).json({ error: `${missing} is required` });

    const thesis = await findUserThesis(userIdFrom(req), req.body.thesisId);
    const authorization = await authorizePaperTrade({
      userId: userIdFrom(req),
      thesis,
      market: String(req.body.market),
      assetClass: req.body.assetClass,
      symbol: String(req.body.symbol),
      direction: req.body.direction,
      timeframe: req.body.timeframe,
      setupName: req.body.setupName,
      entry: toNumber(req.body.entry),
      stop: toNumber(req.body.stop),
      target: toNumber(req.body.target),
      size: toNumber(req.body.size),
      riskAmount: toNumber(req.body.riskAmount),
      entryReason: String(req.body.entryReason),
      session: req.body.session ? String(req.body.session) : undefined,
      newsContext: req.body.newsContext ? String(req.body.newsContext) : undefined,
      correlationNotes: req.body.correlationNotes ? String(req.body.correlationNotes) : undefined,
    });

    if (!authorization.authorized) {
      const errorDetail = classifyGovernanceError(authorization.decision.checklist);
      return res.status(409).json({
        error: zarErrorMessage(errorDetail, "Paper trade not authorized by governance layer"),
        errorDetail,
        authorization: authorization.decision,
      });
    }

    const trade = await TradingStore.openPaperTrade({
      userId: userIdFrom(req),
      thesisId: req.body.thesisId,
      market: String(req.body.market),
      assetClass: req.body.assetClass,
      symbol: String(req.body.symbol).toUpperCase(),
      direction: req.body.direction,
      timeframe: req.body.timeframe,
      setupName: req.body.setupName || thesis?.setupType,
      entry: toNumber(req.body.entry),
      stop: toNumber(req.body.stop),
      target: toNumber(req.body.target),
      size: toNumber(req.body.size),
      riskAmount: toNumber(req.body.riskAmount),
      managementStyle: toManagementStyle(req.body.managementStyle),
      entryReason: String(req.body.entryReason),
      screenshots: toArray(req.body.screenshots),
      lessonsLearned: toArray(req.body.lessonsLearned),
      ruleViolations: toArray(req.body.ruleViolations),
      authorizationDecisionId: authorization.decision.id,
      authorizationDecision: authorization.decision.decision as AuthorizationDecision,
      executionMode: "internal",
      executionEnvironment: "simulation",
    });
    res.json({ trade, authorization: authorization.decision });
  });

  /**
   * Check open paper trades against live prices and auto-close any that
   * have hit their target (win) or stop (loss). This is how ZAR's proposals
   * are proven objectively over the validation sample.
   */
  app.post("/api/trading/paper-trades/resolve", isAuthenticated, async (req: any, res) => {
    const result = await resolveOpenPaperTrades(userIdFrom(req));
    res.json(result);
  });

  app.post("/api/trading/paper-trades/:id/close", isAuthenticated, async (req: any, res) => {
    const missing = requireFields(req.body || {}, ["exitPrice"]);
    if (missing) return res.status(400).json({ error: `${missing} is required` });

    const userId = userIdFrom(req);
    const trades = await TradingStore.listPaperTrades(userId);
    const existing = trades.find((candidate) => candidate.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Paper trade not found" });

    // Submit an external exit through its own durable intent. Broker
    // acceptance is not a fill: the internal trade stays open until exact-id
    // reconciliation confirms the exit filled and the same intent is resumed.
    let webullOrder;
    if (
      existing.status === "open" &&
      existing.executionProvider === "webull" &&
      ["submitted", "partially_filled", "filled"].includes(existing.externalOrderStatus || "")
    ) {
      const expectedEnvironment =
        existing.executionEnvironment === "external_paper" || existing.executionMode === "external_paper"
          ? "sandbox"
          : "production";
      let execution;
      try {
        execution = await executeExternalOrder({
          userId,
          provider: "webull",
          environment: expectedEnvironment,
          accountId: existing.externalAccountId,
          intentId: String(req.body.orderIntentId || req.get("Idempotency-Key") || ""),
          request: {
            kind: "webull_close",
            tradeId: existing.id,
            symbol: existing.symbol,
            direction: existing.direction,
            quantity: existing.size || 1,
            exitPrice: toNumber(req.body.exitPrice),
            exitReason: req.body.exitReason ? String(req.body.exitReason) : null,
            lessonsLearned: toArray(req.body.lessonsLearned),
            ruleViolations: toArray(req.body.ruleViolations),
          },
        }, async (clientOrderId) => {
          const order = await placeWebullCloseOrder(userId, {
            symbol: existing.symbol,
            side: existing.direction === "short" ? "BUY" : "SELL",
            quantity: existing.size || 1,
            orderType: "LIMIT",
            limitPrice: toNumber(req.body.exitPrice),
            clientOrderId,
          }, expectedEnvironment, existing.externalAccountId);
          return {
            outcome: order.outcome || (order.ok ? "accepted" : "rejected"),
            brokerOrderId: order.orderId || order.clientOrderId,
            message: order.message,
          };
        });
      } catch (error: any) {
        return res.status(error instanceof ExternalOrderConflictError ? 409 : 400).json({ error: error?.message || "Invalid exit intent." });
      }
      const intent = execution.intent;
      webullOrder = {
        ok: ["submitted", "partially_filled", "filled"].includes(intent.status),
        outcome: ["submitted", "partially_filled", "filled"].includes(intent.status)
          ? "accepted"
          : ["rejected", "cancelled"].includes(intent.status)
            ? "rejected"
            : "unknown",
        orderId: intent.brokerOrderId,
        clientOrderId: intent.clientOrderId,
        environment: intent.environment,
        message: intent.message,
      };
      if (["submitting", "submitted", "partially_filled"].includes(intent.status)) {
        if (intent.status !== "submitting") await linkExternalOrderTrade(userId, "webull", intent.id, existing.id);
        return res.status(202).json({
          trade: existing,
          webullOrder,
          orderIntent: { ...intent, tradeId: existing.id },
          message: intent.status === "submitting"
            ? "Exit submission is already in progress. Reconcile or retry this same close intent; do not create a replacement."
            : "The broker accepted the exit, but the trade remains open until the exit is confirmed filled. Reconcile and resume this same close intent.",
        });
      }
      if (intent.status !== "filled") {
        return res.status(409).json({
          error: `The trade remains open because the broker exit is not confirmed filled: ${intent.message}`,
          webullOrder,
          orderIntent: intent,
          reconciliationRequired: intent.status === "unknown" || intent.status === "submitting",
        });
      }
      await linkExternalOrderTrade(userId, "webull", intent.id, existing.id);
    }

    const trade = await TradingStore.closePaperTrade({
      id: req.params.id,
      userId,
      exitPrice: toNumber(req.body.exitPrice),
      exitReason: req.body.exitReason,
      lessonsLearned: toArray(req.body.lessonsLearned),
      ruleViolations: toArray(req.body.ruleViolations),
    });
    if (!trade) return res.status(404).json({ error: "Paper trade not found" });
    res.json({ trade, webullOrder });
  });

  app.get("/api/trading/performance", isAuthenticated, async (req: any, res) => {
    const report = await TradingStore.getPerformance(userIdFrom(req));
    res.json({ report });
  });

  app.post("/api/trading/governance/review", isAuthenticated, async (req: any, res) => {
    const governanceDecision = await governanceReview(userIdFrom(req));
    res.json({ governanceDecision });
  });

  app.get("/api/trading/governance/paper-settings", isAuthenticated, async (req: any, res) => {
    const settings = await TradingStore.getPaperGovernanceSettings(userIdFrom(req));
    res.json({ settings });
  });

  app.patch("/api/trading/governance/paper-settings", isAuthenticated, async (req: any, res) => {
    const body = req.body || {};
    const patch: PaperGovernanceSettingsPatch = {};
    const mode = toGovernanceMode(body.mode);
    if (mode) patch.mode = mode;
    if (body.checks && typeof body.checks === "object") patch.checks = body.checks;
    if (body.thresholds && typeof body.thresholds === "object") {
      const thresholds: Partial<PaperTradingGovernanceSettings["thresholds"]> = {};
      for (const key of ["minimumRiskReward", "maxRiskPerPaperTrade", "maxNegativeDrawdown", "requiredSampleSize"]) {
        if (body.thresholds[key] !== undefined) {
          thresholds[key as keyof PaperTradingGovernanceSettings["thresholds"]] = toNumber(body.thresholds[key]);
        }
      }
      patch.thresholds = thresholds;
    }
    const settings = await TradingStore.updatePaperGovernanceSettings(userIdFrom(req), patch);
    res.json({ settings });
  });

  app.get("/api/trading/governance/decisions", isAuthenticated, async (req: any, res) => {
    const decisions = await TradingStore.listGovernanceDecisions(userIdFrom(req));
    res.json({ decisions });
  });

  app.get("/api/trading/governance/incidents", isAuthenticated, async (req: any, res) => {
    const incidents = await TradingStore.listIncidentReports(userIdFrom(req));
    res.json({ incidents });
  });
}
