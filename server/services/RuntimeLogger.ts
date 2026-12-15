import { randomUUID } from "crypto";
import type { NextFunction, Request, Response } from "express";

const SENSITIVE_KEY = /(authorization|cookie|credential|password|secret|token|api.?key|app.?key|private.?key)/i;
const REDACTED_TEXT = /(Bearer\s+)[^\s,;]+|([?&](?:access_?token|token|key|secret|password)=)[^\s&#]+/gi;

function scrubString(value: string): string {
  return value
    .replace(REDACTED_TEXT, (_match, bearer: string | undefined, query: string | undefined) => {
      return `${bearer || query || ""}<redacted>`;
    })
    .slice(0, 2_000);
}

export function redactRuntimeValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return scrubString(value);
  if (value == null || typeof value !== "object") return value;
  if (depth >= 5) return "<truncated>";
  if (seen.has(value)) return "<circular>";
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactRuntimeValue(item, depth + 1, seen));
  return Object.fromEntries(
    Object.entries(value).slice(0, 100).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key) ? "<redacted>" : redactRuntimeValue(item, depth + 1, seen),
    ]),
  );
}

export async function logRuntimeEvent(event: Record<string, unknown>): Promise<void> {
  console.log(JSON.stringify(redactRuntimeValue({ timestamp: new Date().toISOString(), ...event })));
}

/** Emits one structured access event without query strings, bodies, or cookies. */
export function requestLogging(req: Request, res: Response, next: NextFunction): void {
  const requestId = randomUUID();
  const startedAt = Date.now();
  const requestPath = req.originalUrl.split("?", 1)[0];
  res.setHeader("X-Request-Id", requestId);
  res.on("finish", () => {
    void logRuntimeEvent({
      level: res.statusCode >= 500 ? "error" : "info",
      source: "http",
      event: "request.completed",
      requestId,
      method: req.method,
      path: requestPath,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
    });
  });
  next();
}
