import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";
import { sql, type SQL } from "drizzle-orm";

import { db } from "./db";

export const BACKUP_TABLES = [
  "trading_state",
  "budget_state",
  "capital_migration_batches",
  "auth_grant_nonces",
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

interface BackupTablePayload {
  rowCount: number;
  sha256: string;
  rows: unknown[];
}

export interface StateBackup {
  format: "zillion-state-backup-v1";
  createdAt: string;
  tables: Record<BackupTable, BackupTablePayload>;
}

const QUERIES: Record<BackupTable, SQL> = {
  trading_state: sql`SELECT scope, key, data, updated_at FROM trading_state ORDER BY scope, key`,
  budget_state: sql`SELECT user_id, kind, data, updated_at FROM budget_state ORDER BY user_id, kind`,
  capital_migration_batches: sql`
    SELECT id, source_repository, source_commit, schema_version, started_at, completed_at,
      actor, counts, checksum, outcome, created_at
    FROM capital_migration_batches ORDER BY id
  `,
  auth_grant_nonces: sql`
    SELECT nonce, kind, owner_user_id, expires_at, consumed_at
    FROM auth_grant_nonces ORDER BY nonce
  `,
};

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function digestText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function buildStateBackup(
  rowsByTable: Record<BackupTable, unknown[]>,
  createdAt = new Date().toISOString(),
): StateBackup {
  const tables = {} as StateBackup["tables"];
  for (const table of BACKUP_TABLES) {
    const rows = rowsByTable[table];
    tables[table] = { rowCount: rows.length, sha256: digest(rows), rows };
  }
  return { format: "zillion-state-backup-v1", createdAt, tables };
}

function backupName(createdAt: string): string {
  return `zillion-state-${createdAt.replace(/[:.]/g, "-")}.json`;
}

/** Creates a sensitive, deterministic logical backup without printing row data. */
export async function createStateBackup(outputDirectory: string): Promise<{ filePath: string; backup: StateBackup }> {
  if (!db) throw new Error("DATABASE_URL is required to create a state backup.");
  const rowsByTable = {} as Record<BackupTable, unknown[]>;
  for (const table of BACKUP_TABLES) {
    const result = (await db.execute(QUERIES[table])) as { rows?: unknown[] } | unknown[];
    rowsByTable[table] = Array.isArray(result) ? result : result.rows || [];
  }
  const backup = buildStateBackup(rowsByTable);
  const serialized = `${JSON.stringify(backup, null, 2)}\n`;
  await fs.mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const filePath = path.resolve(outputDirectory, backupName(backup.createdAt));
  await fs.writeFile(filePath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
  const checksum = digestText(serialized);
  await fs.writeFile(`${filePath}.sha256`, `${checksum}  ${path.basename(filePath)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  return { filePath, backup };
}

export async function verifyStateBackupFile(filePath: string): Promise<Record<BackupTable, number>> {
  const serialized = await fs.readFile(filePath, "utf8");
  let parsed: StateBackup;
  try {
    parsed = JSON.parse(serialized) as StateBackup;
  } catch {
    throw new Error("State backup is not valid JSON.");
  }
  if (parsed.format !== "zillion-state-backup-v1" || !parsed.tables) {
    throw new Error("Unsupported or incomplete ZILLION state backup.");
  }

  try {
    const sidecar = await fs.readFile(`${filePath}.sha256`, "utf8");
    const expected = sidecar.trim().split(/\s+/)[0];
    if (expected && expected !== digestText(serialized)) throw new Error("State backup file checksum does not match its sidecar.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const counts = {} as Record<BackupTable, number>;
  for (const table of BACKUP_TABLES) {
    const payload = parsed.tables[table];
    if (!payload || !Array.isArray(payload.rows)) throw new Error(`State backup is missing ${table}.`);
    if (payload.rowCount !== payload.rows.length || payload.sha256 !== digest(payload.rows)) {
      throw new Error(`State backup integrity check failed for ${table}.`);
    }
    counts[table] = payload.rowCount;
  }
  return counts;
}
