import type { Express } from "express";
import { randomUUID } from "crypto";

import { isAuthenticated } from "../localAuth";
import {
  getEvaluationReport,
  saveEvaluationConfig,
  startEvaluation,
  resetEvaluation,
} from "../zcos/trading/EvaluationEngine";
import { getExternalPaperReport } from "../zcos/trading/ExternalPaperEngine";
import { getQualificationReport } from "../zcos/trading/QualificationEngine";
import { getLiveState, saveLiveConfig, setKillSwitch } from "../zcos/trading/LiveTradingEngine";
import { createLiveOrderApproval } from "../zcos/trading/LiveOrderApproval";
import { userIdFrom, toNumber } from "./trading-route-helpers";

/** Progression stages beyond paper trading: external paper, evaluation, qualification, live. */
export function registerTradingStagesRoutes(app: Express): void {
  /* ---- Stage 5: External paper trading ---- */
  app.get("/api/trading/external-paper", isAuthenticated, async (req: any, res) => {
    res.json({ report: await getExternalPaperReport(userIdFrom(req)) });
  });

  /* ---- Stage 6: Funded account (evaluation) ---- */
  app.get("/api/trading/evaluation", isAuthenticated, async (req: any, res) => {
    res.json({ report: await getEvaluationReport(userIdFrom(req)) });
  });

  app.patch("/api/trading/evaluation/config", isAuthenticated, async (req: any, res) => {
    const b = req.body || {};
    const patch: Record<string, unknown> = {};
    for (const k of ["startingBalance", "profitTarget", "maxDailyLoss", "maxTotalDrawdown", "minTradingDays"]) {
      if (b[k] !== undefined) patch[k] = toNumber(b[k]);
    }
    if (b.provider) patch.provider = String(b.provider);
    await saveEvaluationConfig(userIdFrom(req), patch);
    res.json({ report: await getEvaluationReport(userIdFrom(req)) });
  });

  app.post("/api/trading/evaluation/start", isAuthenticated, async (req: any, res) => {
    res.json({ report: await startEvaluation(userIdFrom(req)) });
  });

  app.post("/api/trading/evaluation/reset", isAuthenticated, async (req: any, res) => {
    res.json({ report: await resetEvaluation(userIdFrom(req)) });
  });

  /* ---- Stage 6: Qualification ---- */
  app.get("/api/trading/qualification", isAuthenticated, async (req: any, res) => {
    res.json({ report: await getQualificationReport(userIdFrom(req)) });
  });

  /* ---- Stage 7: Live trading (governed) ---- */
  app.get("/api/trading/live", isAuthenticated, async (req: any, res) => {
    res.json({ state: await getLiveState(userIdFrom(req)) });
  });

  // Prepares a short-lived approval; a separate exact-order submission is
  // still required. This is the two-step path for providers without a
  // proposal endpoint that already embeds an approval token.
  app.post("/api/trading/live/approvals", isAuthenticated, async (req: any, res) => {
    const provider = String((req.body || {}).provider || "").toLowerCase();
    const order = (req.body || {}).order;
    if (!["webull", "tradovate"].includes(provider)) {
      return res.status(400).json({ error: "A supported live execution provider is required." });
    }
    if (!order || typeof order !== "object" || Array.isArray(order)) {
      return res.status(400).json({ error: "The exact order object is required." });
    }
    try {
      const approval = await createLiveOrderApproval(userIdFrom(req), provider, order);
      res.json({ ...approval, orderIntentId: randomUUID() });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Could not prepare the order approval." });
    }
  });

  app.patch("/api/trading/live/config", isAuthenticated, async (req: any, res) => {
    const b = req.body || {};
    const patch: Record<string, unknown> = {};
    for (const k of ["maxRiskPerTrade", "maxDailyLoss", "maxTotalDrawdown"]) {
      if (b[k] !== undefined) patch[k] = toNumber(b[k]);
    }
    try {
      await saveLiveConfig(userIdFrom(req), patch);
      res.json({ state: await getLiveState(userIdFrom(req)) });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid live risk configuration." });
    }
  });

  app.post("/api/trading/live/kill-switch", isAuthenticated, async (req: any, res) => {
    const armed = Boolean((req.body || {}).armed);
    res.json({ state: await setKillSwitch(userIdFrom(req), armed) });
  });
}
