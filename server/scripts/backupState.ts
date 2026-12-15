import path from "path";

import { createStateBackup, BACKUP_TABLES } from "../stateBackup";
import { gracefulShutdown } from "../db";

async function main(): Promise<void> {
  const outputDirectory = path.resolve(process.argv[2] || process.env.BACKUP_DIR || ".backups");
  const { filePath, backup } = await createStateBackup(outputDirectory);
  const counts = Object.fromEntries(BACKUP_TABLES.map((table) => [table, backup.tables[table].rowCount]));
  console.log(JSON.stringify({ ok: true, filePath, counts }));
}

void main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "State backup failed.");
    process.exitCode = 1;
  })
  .finally(gracefulShutdown);
