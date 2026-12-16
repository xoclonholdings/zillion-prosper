import path from "path";
import type { Server } from "http";
import express from "express";

import { loadRuntimeConfig } from "./config";
import { checkDatabaseConnection, gracefulShutdown, isDatabaseRequired } from "./db";
import { setupLocalAuth } from "./localAuth";
import { checkMigrationReadiness, runMigrations } from "./migrations";
import { registerBudgetRoutes } from "./routes-modules/budget";
import { registerCapitalAgentRoutes } from "./routes-modules/capital-agent";
import { registerTradingRoutes } from "./routes-modules/trading";
import { registerTradingProgressionRoutes } from "./routes-modules/trading-progression";
import { registerTradingTrainingRoutes } from "./routes-modules/trading-training";
import { logRuntimeEvent, requestLogging } from "./services/RuntimeLogger";
import { migrateStoredMarketDataKeys } from "./zcos/trading/MarketDataKeysStore";
import { migrateStoredIntegrationCredentials } from "./zcos/trading/TradingIntegrationsStore";
import { migrateStoredTradovateCredentials } from "./zcos/trading/TradovateBridge";
import { isLiveTradingCertified } from "./zcos/trading/LiveCertification";

const config = loadRuntimeConfig();
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use((req, res, next) => {
  const origin = String(req.headers.origin || "");
  const allowed = Boolean(origin && config.frontendOrigin && origin === config.frontendOrigin);
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", config.frontendOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") {
    if (origin && !allowed) {
      res.status(403).json({ error: "Origin is not allowed." });
      return;
    }
    res.sendStatus(204);
    return;
  }
  next();
});
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (req.path.startsWith("/api/") || req.path.startsWith("/auth/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  if (config.production) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});
app.use(requestLogging);

function liveTradingStatus() {
  const certified = isLiveTradingCertified();
  return {
    liveTradingCertified: certified,
    liveTradingStatus: certified
      ? "certified_subject_to_order_gates"
      : "blocked_pending_separate_certification",
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "zillion-prosper-capital", ...liveTradingStatus() });
});

app.get("/health/ready", async (_req, res) => {
  try {
    const database = await checkDatabaseConnection();
    const migrations = database && (await checkMigrationReadiness());
    const ready = database && migrations;
    res.status(ready ? 200 : 503).json({
      ok: ready,
      service: "zillion-prosper-capital",
      database: database ? "reachable" : "unavailable",
      migrations: migrations ? "ready" : "not_ready",
      ...liveTradingStatus(),
    });
  } catch {
    res.status(503).json({
      ok: false,
      service: "zillion-prosper-capital",
      database: "unavailable",
      migrations: "not_ready",
      ...liveTradingStatus(),
    });
  }
});

setupLocalAuth(app);
registerBudgetRoutes(app);
registerTradingRoutes(app);
registerTradingProgressionRoutes(app);
registerTradingTrainingRoutes(app);
registerCapitalAgentRoutes(app);

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

const dist = path.resolve(import.meta.dirname, "../dist/client");
if (config.production) {
  app.use(express.static(dist));
  app.get("*", (_req, res) => res.sendFile(path.resolve(dist, "index.html")));
}

app.use((error: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const malformedJson = error?.type === "entity.parse.failed";
  const status = malformedJson ? 400 : 500;
  void logRuntimeEvent({
    level: status >= 500 ? "error" : "warn",
    source: "http",
    event: "request.failed",
    requestId: res.getHeader("X-Request-Id"),
    method: req.method,
    path: req.originalUrl.split("?", 1)[0],
    error: malformedJson ? "Malformed JSON body" : error instanceof Error ? error.message : String(error),
  });
  res.status(status).json({ error: malformedJson ? "Malformed JSON body." : "Internal server error." });
});

async function start(): Promise<Server> {
  const databaseHealthy = await checkDatabaseConnection().catch(() => false);
  if (databaseHealthy) {
    await runMigrations();
  } else if (isDatabaseRequired()) {
    throw new Error("PostgreSQL is required for ZILLION Prosper.");
  }

  const migratedIntegrations = await migrateStoredIntegrationCredentials();
  const migratedMarketData = await migrateStoredMarketDataKeys();
  const migratedTradovate = await migrateStoredTradovateCredentials();
  if (migratedIntegrations > 0 || migratedMarketData || migratedTradovate > 0) {
    await logRuntimeEvent({
      level: "info",
      source: "security",
      event: "legacy_credentials_encrypted",
      integrationRecords: migratedIntegrations,
      marketDataRecord: migratedMarketData,
      tradovateRecords: migratedTradovate,
    });
  }

  const server = app.listen(config.port, "0.0.0.0", () => {
    void logRuntimeEvent({
      level: "info",
      source: "runtime",
      event: "server.started",
      port: config.port,
      production: config.production,
      liveTradingCertified: isLiveTradingCertified(),
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void logRuntimeEvent({ level: "info", source: "runtime", event: "server.stopping", signal });
    const forceExit = setTimeout(() => {
      console.error("Graceful shutdown timed out.");
      process.exit(1);
    }, config.shutdownTimeoutMs);
    forceExit.unref();
    server.close((error) => {
      void gracefulShutdown().then(() => {
        clearTimeout(forceExit);
        process.exit(error ? 1 : 0);
      });
    });
    server.closeIdleConnections?.();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => shutdown(signal));
  return server;
}

void start().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
