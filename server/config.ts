export interface RuntimeConfig {
  production: boolean;
  port: number;
  frontendOrigin: string;
  zcosCapabilityBaseUrl: string;
  shutdownTimeoutMs: number;
}

function requiredSecret(env: NodeJS.ProcessEnv, name: string, errors: string[]): void {
  if ((env[name]?.trim().length || 0) < 32) {
    errors.push(`${name} must contain at least 32 characters.`);
  }
}

function httpUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  production: boolean,
  errors: string[],
  originOnly = false,
): string {
  const raw = env[name]?.trim() || "";
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("protocol");
    if (production && parsed.protocol !== "https:") throw new Error("https");
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("components");
    if (originOnly && parsed.pathname !== "/") throw new Error("origin");
    return originOnly ? parsed.origin : raw.replace(/\/$/, "");
  } catch {
    const requirement = production ? "an HTTPS URL" : "an HTTP(S) URL";
    errors.push(`${name} must be ${requirement}${originOnly ? " origin without a path, query, or fragment" : " without credentials, query, or fragment"}.`);
    return "";
  }
}

function integerSetting(
  raw: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
  errors: string[],
): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    errors.push(`${name} must be an integer from ${minimum} through ${maximum}.`);
    return fallback;
  }
  return value;
}

/** Validates deployment configuration before the HTTP listener accepts traffic. */
export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const production = env.NODE_ENV === "production";
  const errors: string[] = [];
  if (production) {
    if (!env.DATABASE_URL?.trim()) errors.push("DATABASE_URL is required in production.");
    if (env.REQUIRE_DATABASE !== "true") errors.push("REQUIRE_DATABASE must be true in production.");
    requiredSecret(env, "ZILLION_CAPABILITY_SECRET", errors);
    requiredSecret(env, "ZILLION_CREDENTIAL_ENCRYPTION_KEY", errors);
    if (!env.ZCOS_CAPABILITY_BASE_URL?.trim()) errors.push("ZCOS_CAPABILITY_BASE_URL is required in production.");
  }

  const frontendOrigin = httpUrl(env, "FRONTEND_URL", production, errors, true);
  const zcosCapabilityBaseUrl = httpUrl(env, "ZCOS_CAPABILITY_BASE_URL", production, errors);
  const port = integerSetting(env.PORT, 5001, 1, 65535, "PORT", errors);
  const shutdownTimeoutMs = integerSetting(
    env.SHUTDOWN_TIMEOUT_MS,
    10_000,
    1_000,
    60_000,
    "SHUTDOWN_TIMEOUT_MS",
    errors,
  );

  if (errors.length > 0) {
    throw new Error(`Invalid ZILLION runtime configuration:\n- ${errors.join("\n- ")}`);
  }
  return { production, port, frontendOrigin, zcosCapabilityBaseUrl, shutdownTimeoutMs };
}
