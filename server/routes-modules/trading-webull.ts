import type { Express } from "express";
import { randomUUID } from "crypto";

import { isAuthenticated } from "../localAuth";
import type { AuthorizationDecision } from "../../shared/trading-types";
import { proposeTrade, webullTradeDataAdapter } from "../zcos/trading/TradeProposalService";
import { authorizePaperTrade } from "../zcos/trading/TradingGovernanceEngine";
import { TradingStore } from "../zcos/trading/TradingStore";
import { getExternalPaperReport } from "../zcos/trading/ExternalPaperEngine";
import { getPolymarketUsStatus } from "../zcos/trading/PolymarketUsBridge";
import {
  createLiveOrderApproval,
  consumeLiveOrderApproval,
} from "../zcos/trading/LiveOrderApproval";
import {
  getWebullStatus,
  listWebullAccounts,
  listWebullOrders,
  listWebullPositions,
  placeWebullPaperOrder,
  placeWebullLiveOrder,
  saveWebullCredentials,
  testWebullConnection,
} from "../zcos/trading/WebullBridge";
import {
  executeExternalOrder,
  ensureExternalOrderTrade,
  ExternalOrderConflictError,
} from "../zcos/trading/ExternalOrderLifecycle";
import { classifyGovernanceError } from "../services/ErrorContract";
import { zarErrorMessage } from "../../shared/error-contract";
import {
  userIdFrom,
  toNumber,
  toArray,
  toManagementStyle,
  requireFields,
  findUserThesis,
} from "./trading-route-helpers";

function equityRiskAmount(entry: number, stop: number, size: number, declaredRisk: unknown): number {
  const structuralRisk = Math.abs(entry - stop) * size;
  const declared = toNumber(declaredRisk);
  return Math.max(structuralRisk, declared > 0 ? declared : 0);
}

function webullApprovalPayload(input: {
  accountId?: string;
  thesisId?: unknown;
  symbol: unknown;
  direction: unknown;
  entry: number;
  stop: number;
  target: number;
  size: number;
  riskAmount: number;
}): Record<string, unknown> {
  return {
    accountId: input.accountId || null,
    thesisId: input.thesisId ? String(input.thesisId) : null,
    symbol: String(input.symbol).toUpperCase(),
    direction: String(input.direction),
    entry: input.entry,
    stop: input.stop,
    target: input.target,
    size: input.size,
    riskAmount: input.riskAmount,
    orderType: "LIMIT",
  };
}

/** Execution-adapter discovery plus the Webull execution bridge. */
export function registerTradingWebullRoutes(app: Express): void {
  /* ---- Execution adapters (readiness + read-only discovery) ---- */
  app.get("/api/trading/execution/adapters", isAuthenticated, async (req: any, res) => {
    const userId = userIdFrom(req);
    const [webull, polymarket] = await Promise.all([
      getWebullStatus(userId),
      getPolymarketUsStatus(userId),
    ]);
    res.json({ adapters: [webull, polymarket] });
  });

  app.get("/api/trading/execution/webull/status", isAuthenticated, async (req: any, res) => {
    res.json({ status: await getWebullStatus(userIdFrom(req)) });
  });

  /* ---- Webull execution bridge ---- */
  app.get("/api/trading/webull/status", isAuthenticated, async (req: any, res) => {
    res.json({ status: await getWebullStatus(userIdFrom(req)) });
  });

  app.post("/api/trading/webull/credentials", isAuthenticated, async (req: any, res) => {
    try {
      const b = req.body || {};
      const status = await saveWebullCredentials(userIdFrom(req), {
        appKey: b.appKey ? String(b.appKey) : undefined,
        appSecret: b.appSecret ? String(b.appSecret) : undefined,
        endpoint: b.endpoint ? String(b.endpoint) : undefined,
        accountId: b.accountId ? String(b.accountId) : undefined,
        environment: b.environment ? String(b.environment) : undefined,
        accessToken: b.accessToken ? String(b.accessToken) : undefined,
      });
      res.json({ status });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Could not save Webull connection." });
    }
  });

  app.post("/api/trading/webull/test", isAuthenticated, async (req: any, res) => {
    const result = await testWebullConnection(userIdFrom(req));
    res.status(result.ok ? 200 : 502).json({ result, status: await getWebullStatus(userIdFrom(req)) });
  });

  app.get("/api/trading/webull/accounts", isAuthenticated, async (req: any, res) => {
    res.json(await listWebullAccounts(userIdFrom(req)));
  });

  app.get("/api/trading/webull/positions", isAuthenticated, async (req: any, res) => {
    res.json(await listWebullPositions(userIdFrom(req)));
  });

  app.get("/api/trading/webull/orders", isAuthenticated, async (req: any, res) => {
    res.json(await listWebullOrders(userIdFrom(req)));
  });

  app.post("/api/trading/webull/propose", isAuthenticated, async (req: any, res) => {
    try {
      const userId = userIdFrom(req);
      const status = await getWebullStatus(userId);
      if (!status.connected) {
        return res.status(409).json({
          error: status.note || "Webull paper account is not connected.",
          status,
        });
      }

      const asset = req.body.asset || req.body.assetClass || "stock";
      const market = req.body.market ? String(req.body.market) : "US";
      const recentTrades = await TradingStore.listPaperTrades(userId);
      const avoidSymbols = recentTrades
        .filter((trade) => trade.executionMode === "external_paper")
        .slice(0, 12)
        .map((trade) => trade.symbol);

      const result = await proposeTrade({
        userId,
        adapter: webullTradeDataAdapter(userId),
        asset,
        market,
        symbol: req.body.symbol ? String(req.body.symbol) : undefined,
        directionPreference: req.body.directionPreference || "auto",
        timeframe: req.body.timeframe ? String(req.body.timeframe) : undefined,
        avoidSymbols,
        notesPrefix: "Webull external paper proposal.",
      });

      if (result.kind === "error") return res.status(result.statusCode).json({ action: "no_trade", error: result.error });
      if (result.kind === "no_trade") {
        return res.json({
          action: "no_trade",
          symbol: result.symbol,
          marketData: result.marketData,
          signal: result.signal,
          reason: result.reason,
          status,
        });
      }
      let approval;
      if (status.mode === "production") {
        const entry = toNumber(result.strategy.entry);
        const stop = toNumber(result.strategy.stop);
        const target = toNumber(result.strategy.target);
        const size = toNumber(result.strategy.size, 1);
        const riskAmount = equityRiskAmount(entry, stop, size, result.strategy.riskAmount);
        approval = await createLiveOrderApproval(userId, "webull", webullApprovalPayload({
          accountId: status.saved?.accountId,
          thesisId: result.thesisId,
          symbol: result.strategy.symbol,
          direction: result.strategy.direction,
          entry,
          stop,
          target,
          size,
          riskAmount,
        }));
      }
      res.json({
        action: result.strategy.direction === "long" ? "buy" : "sell",
        ...result.strategy,
        thesisId: result.thesisId,
        managementStyle: "bracket",
        marketData: result.marketData,
        signal: result.signal,
        recommendedSymbol: result.recommendedSymbol,
        approvalToken: approval?.approvalToken,
        approvalExpiresAt: approval?.expiresAt,
        orderIntentId: randomUUID(),
        status,
      });
    } catch (error: any) {
      const message = error?.message || "Webull trade proposal failed";
      const statusCode = String(message).toLowerCase().includes("webull") ? 422 : 500;
      res.status(statusCode).json({ error: message });
    }
  });

  app.post("/api/trading/webull/paper-orders", isAuthenticated, async (req: any, res) => {
    const userId = userIdFrom(req);
    const status = await getWebullStatus(userId);
    if (!status.connected) {
      return res.status(409).json({
        error: status.note || "Webull paper account is not connected.",
        status,
      });
    }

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

    const thesis = await findUserThesis(userId, req.body.thesisId);
    const authorization = await authorizePaperTrade({
      userId,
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
        error: zarErrorMessage(errorDetail, "Webull paper order not authorized by governance layer"),
        errorDetail,
        authorization: authorization.decision,
      });
    }

    const orderRequest = {
      thesisId: req.body.thesisId ? String(req.body.thesisId) : null,
      market: String(req.body.market),
      assetClass: String(req.body.assetClass),
      symbol: String(req.body.symbol).toUpperCase(),
      direction: String(req.body.direction),
      timeframe: req.body.timeframe ? String(req.body.timeframe) : null,
      entry: toNumber(req.body.entry),
      stop: toNumber(req.body.stop),
      target: toNumber(req.body.target),
      size: toNumber(req.body.size),
      riskAmount: toNumber(req.body.riskAmount),
      entryReason: String(req.body.entryReason),
    };
    let execution;
    try {
      execution = await executeExternalOrder({
        userId,
        provider: "webull",
        environment: "sandbox",
        accountId: status.saved?.accountId,
        intentId: String(req.body.orderIntentId || req.get("Idempotency-Key") || ""),
        request: orderRequest,
      }, async (clientOrderId) => {
        // This still places a real SANDBOX order. The environment guard and
        // governance checks remain in place; the durable intent only prevents
        // a retry from placing the same instruction twice.
        const order = await placeWebullPaperOrder(userId, {
          symbol: orderRequest.symbol,
          side: orderRequest.direction === "short" ? "SELL" : "BUY",
          quantity: orderRequest.size || 1,
          orderType: "LIMIT",
          limitPrice: orderRequest.entry,
          clientOrderId,
        });
        return {
          outcome: order.outcome || (order.ok ? "accepted" : "rejected"),
          brokerOrderId: order.orderId || order.clientOrderId,
          message: order.message,
        };
      });
    } catch (error: any) {
      return res.status(error instanceof ExternalOrderConflictError ? 409 : 400).json({ error: error?.message || "Invalid order intent." });
    }

    const intent = execution.intent;
    if (intent.status === "submitting") {
      return res.status(202).json({ orderIntent: intent, message: "Submission is already in progress. Refresh or reconcile; do not create a new intent." });
    }
    if (intent.status === "unknown") {
      return res.status(409).json({ error: intent.message, orderIntent: intent, reconciliationRequired: true });
    }
    if (intent.status === "rejected" || intent.status === "cancelled") {
      return res.status(502).json({ error: `Webull did not accept the order: ${intent.message}`, orderIntent: intent });
    }

    const linked = await ensureExternalOrderTrade(userId, "webull", intent.id, () => TradingStore.openPaperTrade({
      userId,
      thesisId: req.body.thesisId,
      market: String(req.body.market),
      assetClass: req.body.assetClass,
      symbol: String(req.body.symbol).toUpperCase(),
      direction: req.body.direction,
      timeframe: req.body.timeframe,
      setupName: req.body.setupName || "Webull paper order",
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
      executionMode: "external_paper",
      executionEnvironment: "external_paper",
      executionProvider: "webull",
      externalOrderIntentId: intent.id,
      externalOrderId: intent.brokerOrderId || intent.clientOrderId,
      externalAccountId: status.saved?.accountId,
      externalOrderStatus: intent.status,
      externalNote: intent.message,
    }));
    if (linked.pending || !linked.trade) {
      return res.status(202).json({ orderIntent: intent, message: "The order is accepted and its internal trade link is being completed. Retry this same intent." });
    }
    const trade = linked.trade;

    res.json({
      trade,
      webullOrder: {
        ok: true,
        outcome: "accepted",
        orderId: intent.brokerOrderId,
        clientOrderId: intent.clientOrderId,
        environment: intent.environment,
        message: intent.message,
      },
      orderIntent: { ...intent, tradeId: trade.id },
      replayed: execution.replayed,
      authorization: authorization.decision,
      status: await getWebullStatus(userId),
      report: await getExternalPaperReport(userId),
    });
  });

  /**
   * Place a REAL order on the connected Webull FUNDED account. This is
   * the live-execution path — separate from /webull/paper-orders above,
   * which only ever runs against sandbox. placeWebullLiveOrder refuses
   * outright unless this connection resolves to production AND every
   * Live-stage governance gate (qualification passed, kill switch armed)
   * is satisfied — mirroring the same gate the Tradovate live order
   * route enforces in trading-tradovate.ts.
   */
  app.post("/api/trading/webull/order", isAuthenticated, async (req: any, res) => {
    const userId = userIdFrom(req);
    const status = await getWebullStatus(userId);
    if (!status.connected) {
      return res.status(409).json({ error: status.note || "Webull is not connected." });
    }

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

    const entry = toNumber(req.body.entry);
    const stop = toNumber(req.body.stop);
    const target = toNumber(req.body.target);
    const size = toNumber(req.body.size);
    const riskAmount = equityRiskAmount(entry, stop, size, req.body.riskAmount);
    if (entry <= 0 || stop <= 0 || target <= 0 || size <= 0 || riskAmount <= 0) {
      return res.status(400).json({ error: "Live orders require positive entry, stop, target, size, and structural risk." });
    }

    const thesis = await findUserThesis(userId, req.body.thesisId);
    const authorization = await authorizePaperTrade({
      userId,
      thesis,
      market: String(req.body.market),
      assetClass: req.body.assetClass,
      symbol: String(req.body.symbol),
      direction: req.body.direction,
      timeframe: req.body.timeframe,
      setupName: req.body.setupName,
      entry,
      stop,
      target,
      size,
      riskAmount,
      entryReason: String(req.body.entryReason),
      session: req.body.session ? String(req.body.session) : undefined,
      newsContext: req.body.newsContext ? String(req.body.newsContext) : undefined,
      correlationNotes: req.body.correlationNotes ? String(req.body.correlationNotes) : undefined,
    });
    if (!authorization.authorized) {
      const errorDetail = classifyGovernanceError(authorization.decision.checklist);
      return res.status(409).json({
        error: zarErrorMessage(errorDetail, "Webull live order not authorized by governance layer"),
        errorDetail,
        authorization: authorization.decision,
      });
    }

    const approvalPayload = webullApprovalPayload({
      accountId: status.saved?.accountId,
      thesisId: req.body.thesisId,
      symbol: req.body.symbol,
      direction: req.body.direction,
      entry,
      stop,
      target,
      size,
      riskAmount,
    });
    let execution;
    try {
      execution = await executeExternalOrder({
        userId,
        provider: "webull",
        environment: "production",
        accountId: status.saved?.accountId,
        intentId: String(req.body.orderIntentId || req.get("Idempotency-Key") || ""),
        request: {
          ...approvalPayload,
          market: String(req.body.market),
          assetClass: String(req.body.assetClass),
          timeframe: req.body.timeframe ? String(req.body.timeframe) : null,
          entryReason: String(req.body.entryReason),
        },
      }, async (clientOrderId) => {
        const approval = await consumeLiveOrderApproval(
          userId,
          "webull",
          req.body.approvalToken,
          approvalPayload,
        );
        if (!approval.approved) return { outcome: "rejected" as const, message: approval.error };
        const order = await placeWebullLiveOrder(userId, {
          symbol: String(req.body.symbol).toUpperCase(),
          side: req.body.direction === "short" ? "SELL" : "BUY",
          quantity: size,
          orderType: "LIMIT",
          limitPrice: entry,
          riskAmount,
          clientOrderId,
        });
        return {
          outcome: order.outcome || (order.ok ? "accepted" : "rejected"),
          brokerOrderId: order.orderId || order.clientOrderId,
          message: order.message,
        };
      });
    } catch (error: any) {
      return res.status(error instanceof ExternalOrderConflictError ? 409 : 400).json({ error: error?.message || "Invalid order intent." });
    }

    const intent = execution.intent;
    if (intent.status === "submitting") {
      return res.status(202).json({ orderIntent: intent, message: "Submission is already in progress. Refresh or reconcile; do not create a new intent." });
    }
    if (intent.status === "unknown") {
      return res.status(409).json({ error: intent.message, orderIntent: intent, reconciliationRequired: true });
    }
    if (intent.status === "rejected" || intent.status === "cancelled") {
      return res.status(403).json({ error: `Webull did not accept the live order: ${intent.message}`, orderIntent: intent });
    }

    const linked = await ensureExternalOrderTrade(userId, "webull", intent.id, () => TradingStore.openPaperTrade({
      userId,
      thesisId: req.body.thesisId,
      market: String(req.body.market),
      assetClass: req.body.assetClass,
      symbol: String(req.body.symbol).toUpperCase(),
      direction: req.body.direction,
      timeframe: req.body.timeframe,
      setupName: req.body.setupName || "Webull live order",
      entry,
      stop,
      target,
      size,
      riskAmount,
      managementStyle: toManagementStyle(req.body.managementStyle),
      entryReason: String(req.body.entryReason),
      screenshots: toArray(req.body.screenshots),
      lessonsLearned: toArray(req.body.lessonsLearned),
      ruleViolations: toArray(req.body.ruleViolations),
      authorizationDecisionId: authorization.decision.id,
      authorizationDecision: authorization.decision.decision as AuthorizationDecision,
      executionMode: "live",
      executionEnvironment: "live",
      executionProvider: "webull",
      externalOrderIntentId: intent.id,
      externalOrderId: intent.brokerOrderId || intent.clientOrderId,
      externalAccountId: status.saved?.accountId,
      externalOrderStatus: intent.status,
      externalNote: intent.message,
    }));
    if (linked.pending || !linked.trade) {
      return res.status(202).json({ orderIntent: intent, message: "The order is accepted and its internal trade link is being completed. Retry this same intent." });
    }
    const trade = linked.trade;

    res.json({
      trade,
      webullOrder: {
        ok: true,
        outcome: "accepted",
        orderId: intent.brokerOrderId,
        clientOrderId: intent.clientOrderId,
        environment: intent.environment,
        message: intent.message,
      },
      orderIntent: { ...intent, tradeId: trade.id },
      replayed: execution.replayed,
      authorization: authorization.decision,
      status: await getWebullStatus(userId),
    });
  });
}
