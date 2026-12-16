import { sql } from "drizzle-orm";
import { db } from "./db";

const REQUIRED_TABLES = [
  "trading_state",
  "budget_state",
  "capital_migration_batches",
  "auth_grant_nonces",
] as const;

export async function checkMigrationReadiness(): Promise<boolean> {
  if (!db) return false;
  const result = await db.execute(sql`
    SELECT count(*)::int AS count
    FROM pg_catalog.pg_tables
    WHERE schemaname = current_schema()
      AND tablename IN ('trading_state', 'budget_state', 'capital_migration_batches', 'auth_grant_nonces')
  `);
  const rows = (result as { rows?: Array<{ count?: number }> }).rows || [];
  return Number(rows[0]?.count || 0) === REQUIRED_TABLES.length;
}

export async function runMigrations(): Promise<void> {
  if (!db) throw new Error("PostgreSQL is unavailable.");
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS trading_state (
      scope varchar NOT NULL,
      key varchar NOT NULL,
      data jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (scope, key)
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS budget_state (
      user_id varchar NOT NULL,
      kind varchar NOT NULL,
      data jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, kind)
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS capital_migration_batches (
      id varchar PRIMARY KEY,
      source_repository varchar NOT NULL,
      source_commit varchar NOT NULL,
      schema_version varchar NOT NULL,
      started_at timestamptz NOT NULL,
      completed_at timestamptz,
      actor varchar NOT NULL,
      counts jsonb NOT NULL DEFAULT '{}'::jsonb,
      checksum varchar,
      outcome varchar NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS auth_grant_nonces (
      nonce varchar PRIMARY KEY,
      kind varchar NOT NULL,
      owner_user_id varchar NOT NULL,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS auth_grant_nonces_expires_at_idx
    ON auth_grant_nonces (expires_at)
  `);
}
