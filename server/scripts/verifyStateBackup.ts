import path from "path";

import { verifyStateBackupFile } from "../stateBackup";

async function main(): Promise<void> {
  const filePath = process.argv[2];
  if (!filePath) throw new Error("Usage: npm run backup:verify -- /secure/path/to/backup.json");
  const counts = await verifyStateBackupFile(path.resolve(filePath));
  console.log(JSON.stringify({ ok: true, filePath: path.resolve(filePath), counts }));
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "State backup verification failed.");
  process.exitCode = 1;
});
