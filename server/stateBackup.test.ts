import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";

import { BACKUP_TABLES, buildStateBackup, verifyStateBackupFile } from "./stateBackup";

const temporaryDirectories: string[] = [];

function fixtureRows(): Record<(typeof BACKUP_TABLES)[number], unknown[]> {
  return {
    trading_state: [{ scope: "journal", key: "owner:1", data: { status: "paper" }, updated_at: "2026-01-01" }],
    budget_state: [{ user_id: "owner", kind: "state", data: { cash: 100 }, updated_at: "2026-01-01" }],
    capital_migration_batches: [],
    auth_grant_nonces: [{ nonce: "used", kind: "launch", owner_user_id: "owner", expires_at: "2026-01-01" }],
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("state backup integrity", () => {
  it("verifies every canonical table and reports counts without row contents", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zillion-backup-test-"));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, "backup.json");
    const backup = buildStateBackup(fixtureRows(), "2026-01-01T00:00:00.000Z");
    await fs.writeFile(filePath, JSON.stringify(backup));
    await expect(verifyStateBackupFile(filePath)).resolves.toEqual({
      trading_state: 1,
      budget_state: 1,
      capital_migration_batches: 0,
      auth_grant_nonces: 1,
    });
  });

  it("rejects modified rows even when the backup remains valid JSON", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zillion-backup-test-"));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, "backup.json");
    const backup = buildStateBackup(fixtureRows());
    (backup.tables.budget_state.rows[0] as any).data.cash = 0;
    await fs.writeFile(filePath, JSON.stringify(backup));
    await expect(verifyStateBackupFile(filePath)).rejects.toThrow(/budget_state/);
  });

  it("rejects a file whose sidecar checksum does not match", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zillion-backup-test-"));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, "backup.json");
    await fs.writeFile(filePath, JSON.stringify(buildStateBackup(fixtureRows())));
    await fs.writeFile(`${filePath}.sha256`, `${"0".repeat(64)}  backup.json\n`);
    await expect(verifyStateBackupFile(filePath)).rejects.toThrow(/sidecar/);
  });
});
