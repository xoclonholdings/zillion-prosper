import fs from "fs/promises";
import path from "path";
import { sql } from "drizzle-orm";

import { db, isDatabaseRequired } from "../../db";
import { HUB_DIR } from "../../utils/repoPaths";

/**
 * Durable persistence for the Trading module.
 *
 * Everything Trading stores (learned knowledge, stage progression,
 * theses, paper trades, and governance history) used to
 * live only in flat JSON files under hub/trading/. On an ephemeral host
 * that directory is wiped on every restart/redeploy, so ZAR forgot what
 * it learned and lost its progress.
 *
 * This module backs that same data with the app's Neon/Drizzle database
 * (a single `trading_state` table of JSONB blobs keyed by scope + key),
 * so it survives restarts like the rest of the app. Local/offline
 * development may still fall back to JSON through callers, but
 * production/Render/REQUIRE_DATABASE=true fails closed instead of using
 * ephemeral files as the source of truth.
 */

let ensured: Promise<void> | null = null;

async function ensureTable(): Promise<boolean> {
  if (!db) {
    if (isDatabaseRequired()) {
      throw new Error("trading_state requires PostgreSQL in this environment.");
    }
    return false;
  }
  if (!ensured) {
    ensured = (async () => {
      await db!.execute(sql`
        CREATE TABLE IF NOT EXISTS trading_state (
          scope varchar NOT NULL,
          key varchar NOT NULL,
          data jsonb NOT NULL,
          updated_at timestamp DEFAULT now(),
          PRIMARY KEY (scope, key)
        );
      `);
    })().catch((error) => {
      ensured = null;
      throw error;
    });
  }
  try {
    await ensured;
    return true;
  } catch (error) {
    if (isDatabaseRequired()) throw error;
    return false;
  }
}

/** True when a database is configured. */
export function tradingDbAvailable(): boolean {
  return !!db;
}

/** True when callers must not fall back to hub/trading JSON files. */
export function tradingPersistenceRequired(): boolean {
  return isDatabaseRequired();
}

/**
 * Read a stored JSON value. Returns null only when the database is
 * unavailable in local/offline development or the row doesn't exist.
 */
export async function readTradingState<T>(scope: string, key: string): Promise<T | null> {
  try {
    if (!(await ensureTable())) return null;
    const result: any = await db!.execute(
      sql`SELECT data FROM trading_state WHERE scope = ${scope} AND key = ${key} LIMIT 1`,
    );
    const rows = result?.rows ?? (Array.isArray(result) ? result : []);
    if (rows.length > 0 && rows[0]?.data != null) {
      return rows[0].data as T;
    }
    return null;
  } catch (error) {
    if (isDatabaseRequired()) throw error;
    return null;
  }
}

/** Upsert a JSON value. Returns false only for local/offline fallback. */
export async function writeTradingState<T>(scope: string, key: string, data: T): Promise<boolean> {
  try {
    if (!(await ensureTable())) return false;
    await db!.execute(sql`
      INSERT INTO trading_state (scope, key, data, updated_at)
      VALUES (${scope}, ${key}, ${JSON.stringify(data)}::jsonb, now())
      ON CONFLICT (scope, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now();
    `);
    return true;
  } catch (error) {
    if (isDatabaseRequired()) throw error;
    return false;
  }
}

const FALLBACK_DIR = path.resolve(HUB_DIR, "trading", "state");

function fallbackFile(scope: string, key: string): string {
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.resolve(FALLBACK_DIR, `${safe(scope)}__${safe(key)}.json`);
}

/**
 * Same contract as readTradingState/writeTradingState, but actually
 * implements the local/offline JSON fallback the module doc promises —
 * readTradingState/writeTradingState alone silently no-op with no
 * database configured, which several callers (TradovateBridge,
 * EvaluationEngine, LiveTradingEngine, MarketDataKeysStore) previously
 * assumed happened automatically. Use these for any new single-object
 * config instead of the raw functions above.
 */
export async function readTradingObject<T>(scope: string, key: string): Promise<T | null> {
  if (tradingDbAvailable() || tradingPersistenceRequired()) {
    const stored = await readTradingState<T>(scope, key);
    if (stored !== null) return stored;
    if (tradingPersistenceRequired()) return null;
  }
  try {
    const raw = await fs.readFile(fallbackFile(scope, key), "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function writeTradingObject<T>(scope: string, key: string, data: T): Promise<void> {
  if (tradingDbAvailable() || tradingPersistenceRequired()) {
    const ok = await writeTradingState(scope, key, data);
    if (ok) return;
    if (tradingPersistenceRequired()) {
      throw new Error(`Unable to persist trading state ${scope}/${key} to PostgreSQL.`);
    }
  }
  await fs.mkdir(FALLBACK_DIR, { recursive: true });
  await fs.writeFile(fallbackFile(scope, key), JSON.stringify(data, null, 2), "utf8");
}

/** List objects in one internal scope, with an optional storage-key prefix. */
export async function listTradingObjects<T>(scope: string, keyPrefix?: string): Promise<Array<{ key: string; data: T }>> {
  if (tradingDbAvailable() || tradingPersistenceRequired()) {
    if (await ensureTable()) {
      const result: any = await db!.execute(sql`
        SELECT key, data FROM trading_state WHERE scope = ${scope}
      `);
      const rows = result?.rows ?? (Array.isArray(result) ? result : []);
      return rows
        .filter((row: any) => row?.key != null && row?.data != null)
        .map((row: any) => ({ key: String(row.key), data: row.data as T }))
        .filter((row: { key: string }) => !keyPrefix || row.key.startsWith(keyPrefix));
    }
    if (tradingPersistenceRequired()) {
      throw new Error(`Unable to list trading state ${scope} from PostgreSQL.`);
    }
  }
  try {
    const prefix = `${scope.replace(/[^a-zA-Z0-9_-]/g, "_")}__${(keyPrefix || "").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const files = (await fs.readdir(FALLBACK_DIR)).filter((file) => file.startsWith(prefix) && file.endsWith(".json"));
    const rows = await Promise.all(files.map(async (file): Promise<{ key: string; data: T } | null> => {
      try {
        const raw = await fs.readFile(path.resolve(FALLBACK_DIR, file), "utf8");
        return { key: file.slice(prefix.length, -5), data: JSON.parse(raw) as T };
      } catch {
        /* Ignore malformed development-only fallback files. */
        return null;
      }
    }));
    return rows.filter((row): row is { key: string; data: T } => row !== null);
  } catch {
    return [];
  }
}

type CreatedTradingObject<T> = { created: true; value: T } | { created: false; value: T };
const creationLocks = new Map<string, Promise<void>>();

/**
 * Atomically creates a durable object, or returns the existing value.
 * PostgreSQL uses INSERT ... ON CONFLICT DO NOTHING across app instances;
 * the development JSON fallback serializes creation per key in this process.
 */
export async function createTradingObjectOnce<T>(
  scope: string,
  key: string,
  data: T,
): Promise<CreatedTradingObject<T>> {
  if (tradingDbAvailable() || tradingPersistenceRequired()) {
    if (await ensureTable()) {
      const inserted: any = await db!.execute(sql`
        INSERT INTO trading_state (scope, key, data, updated_at)
        VALUES (${scope}, ${key}, ${JSON.stringify(data)}::jsonb, now())
        ON CONFLICT (scope, key) DO NOTHING
        RETURNING data
      `);
      const insertedRows = inserted?.rows ?? (Array.isArray(inserted) ? inserted : []);
      if (insertedRows.length > 0) return { created: true, value: data };
      const existing = await readTradingState<T>(scope, key);
      if (existing !== null) return { created: false, value: existing };
      throw new Error(`Unable to create or read trading state ${scope}/${key}.`);
    }
    if (tradingPersistenceRequired()) {
      throw new Error(`Unable to create trading state ${scope}/${key} in PostgreSQL.`);
    }
  }

  const lockKey = `${scope}:${key}`;
  const previous = creationLocks.get(lockKey) || Promise.resolve();
  const run = previous.then(async (): Promise<CreatedTradingObject<T>> => {
    const existing = await readTradingObject<T>(scope, key);
    if (existing !== null) return { created: false, value: existing };
    await writeTradingObject(scope, key, data);
    return { created: true, value: data };
  });
  const tracked = run.then(() => undefined, () => undefined);
  creationLocks.set(lockKey, tracked);
  try {
    return await run;
  } finally {
    if (creationLocks.get(lockKey) === tracked) creationLocks.delete(lockKey);
  }
}

type ConsumableTradingState = { consumedAt?: string };

const consumptionLocks = new Map<string, Promise<void>>();

/**
 * Atomically marks a stored object consumed and returns it exactly once.
 * PostgreSQL uses a conditional UPDATE so concurrent application instances
 * cannot both consume the same approval. The local JSON fallback serializes
 * consumption per key within this process for development and tests.
 */
export async function consumeTradingObjectOnce<T extends ConsumableTradingState>(
  scope: string,
  key: string,
  consumedAt = new Date().toISOString(),
): Promise<T | null> {
  if (tradingDbAvailable() || tradingPersistenceRequired()) {
    if (await ensureTable()) {
      const result: any = await db!.execute(sql`
        UPDATE trading_state
        SET data = jsonb_set(data, '{consumedAt}', ${JSON.stringify(consumedAt)}::jsonb, false),
            updated_at = now()
        WHERE scope = ${scope}
          AND key = ${key}
          AND data->>'consumedAt' IS NULL
        RETURNING data
      `);
      const rows = result?.rows ?? (Array.isArray(result) ? result : []);
      return rows.length > 0 && rows[0]?.data != null ? (rows[0].data as T) : null;
    }
    if (tradingPersistenceRequired()) {
      throw new Error(`Unable to consume trading state ${scope}/${key} from PostgreSQL.`);
    }
  }

  const lockKey = `${scope}:${key}`;
  const previous = consumptionLocks.get(lockKey) || Promise.resolve();
  const run = previous.then(async () => {
    const stored = await readTradingObject<T>(scope, key);
    if (!stored || stored.consumedAt) return null;
    const consumed = { ...stored, consumedAt } as T;
    await writeTradingObject(scope, key, consumed);
    return consumed;
  });
  const tracked = run.then(() => undefined, () => undefined);
  consumptionLocks.set(lockKey, tracked);
  try {
    return await run;
  } finally {
    if (consumptionLocks.get(lockKey) === tracked) consumptionLocks.delete(lockKey);
  }
}
