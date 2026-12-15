import { sql } from "drizzle-orm";

import { db, isDatabaseRequired } from "../../db";
import { logRuntimeEvent } from "../RuntimeLogger";

interface OneUseGrant {
  nonce: string;
  kind: "launch" | "capability";
  sub: string;
  exp: number;
}

export class GrantReplayStorageError extends Error {
  constructor() {
    super("Authentication replay protection is temporarily unavailable.");
    this.name = "GrantReplayStorageError";
  }
}

const consumedLocalNonces = new Map<string, number>();
let lastPruneAt = 0;

function consumeLocal(grant: OneUseGrant): void {
  const now = Math.floor(Date.now() / 1000);
  for (const [nonce, expiresAt] of consumedLocalNonces) {
    if (expiresAt <= now) consumedLocalNonces.delete(nonce);
  }
  if (consumedLocalNonces.has(grant.nonce)) {
    throw new Error(`Capital ${grant.kind} grant was already used.`);
  }
  consumedLocalNonces.set(grant.nonce, grant.exp);
}

async function pruneExpired(now: number): Promise<void> {
  if (!db || now - lastPruneAt < 300_000) return;
  lastPruneAt = now;
  try {
    await db.execute(sql`DELETE FROM auth_grant_nonces WHERE expires_at <= now()`);
  } catch (error) {
    lastPruneAt = 0;
    await logRuntimeEvent({
      level: "warn",
      source: "auth",
      event: "grant_nonce_prune_failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Consumes a one-use grant atomically. PostgreSQL's conditional insert is the
 * cross-instance authority; the map is exclusively a no-database development
 * fallback. Sessions are intentionally reusable and never call this function.
 */
export async function consumeOneUseGrant(grant: OneUseGrant): Promise<void> {
  if (!db) {
    if (isDatabaseRequired()) throw new GrantReplayStorageError();
    consumeLocal(grant);
    return;
  }

  let inserted: unknown;
  try {
    inserted = await db.execute(sql`
      INSERT INTO auth_grant_nonces (nonce, kind, owner_user_id, expires_at)
      VALUES (${grant.nonce}, ${grant.kind}, ${grant.sub}, ${new Date(grant.exp * 1000)})
      ON CONFLICT (nonce) DO NOTHING
      RETURNING nonce
    `);
  } catch {
    throw new GrantReplayStorageError();
  }
  const result = inserted as { rows?: unknown[] } | unknown[];
  const rows = Array.isArray(result) ? result : result.rows || [];
  if (rows.length === 0) throw new Error(`Capital ${grant.kind} grant was already used.`);
  await pruneExpired(Date.now());
}

export function resetGrantReplayForTests(): void {
  consumedLocalNonces.clear();
  lastPruneAt = 0;
}
