import fs from "fs/promises";
import path from "path";

import { gracefulShutdown } from "../db";
import { runSandboxCertification } from "../zcos/trading/SandboxCertification";

function argumentsFrom(argv: string[]): Record<string, string | boolean> {
  const parsed: Record<string, string | boolean> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    const key = argument.slice(2);
    if (key === "confirm-sandbox-order") {
      parsed[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}.`);
    parsed[key] = value;
    index += 1;
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = argumentsFrom(process.argv.slice(2));
  const provider = String(args.provider || "");
  if (provider !== "webull" && provider !== "tradovate") {
    throw new Error("Use --provider webull or --provider tradovate.");
  }
  const userId = String(args["user-id"] || "");
  const accountId = String(args["account-id"] || "");
  const symbol = String(args.symbol || "");
  const limitPrice = Number(args["limit-price"]);
  if (!userId || !accountId || !symbol || !Number.isFinite(limitPrice)) {
    throw new Error("Required: --user-id, --account-id, --symbol, and --limit-price. Credentials must already be stored server-side.");
  }

  const report = await runSandboxCertification({
    userId,
    provider,
    accountId,
    accountSpec: args["account-spec"] ? String(args["account-spec"]) : undefined,
    symbol,
    limitPrice,
    confirmSandboxOrder: args["confirm-sandbox-order"] === true,
    intentId: args["intent-id"] ? String(args["intent-id"]) : undefined,
    timeoutMs: args["timeout-ms"] ? Number(args["timeout-ms"]) : undefined,
    pollIntervalMs: args["poll-interval-ms"] ? Number(args["poll-interval-ms"]) : undefined,
  });
  const outputDirectory = path.resolve(String(args.output || ".certification"));
  await fs.mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const filePath = path.resolve(
    outputDirectory,
    `${report.provider}-${report.environment}-${report.startedAt.replace(/[:.]/g, "-")}.json`,
  );
  await fs.writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(filePath, 0o600);
  console.log(JSON.stringify({ ...report, evidenceFile: filePath }, null, 2));
  if (report.status === "failed") process.exitCode = 1;
}

void main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "Sandbox certification failed.");
    process.exitCode = 1;
  })
  .finally(gracefulShutdown);
