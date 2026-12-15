import { describe, expect, it } from "vitest";

import { loadRuntimeConfig } from "./config";

const productionEnvironment: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://user:password@example.test/database",
  REQUIRE_DATABASE: "true",
  ZILLION_CAPABILITY_SECRET: "capability-secret-with-at-least-32-characters",
  ZILLION_CREDENTIAL_ENCRYPTION_KEY: "credential-key-with-at-least-32-characters",
  ZCOS_CAPABILITY_BASE_URL: "https://zcos.example.test",
  FRONTEND_URL: "https://capital.example.test/",
};

describe("runtime configuration", () => {
  it("accepts explicit secure production settings without exposing their values", () => {
    const config = loadRuntimeConfig(productionEnvironment);
    expect(config.production).toBe(true);
    expect(config.frontendOrigin).toBe("https://capital.example.test");
    expect(config.port).toBe(5001);
  });

  it("fails closed when production persistence or either key is missing", () => {
    expect(() => loadRuntimeConfig({ NODE_ENV: "production" })).toThrow(
      /DATABASE_URL[\s\S]*ZILLION_CAPABILITY_SECRET[\s\S]*ZILLION_CREDENTIAL_ENCRYPTION_KEY/,
    );
  });

  it("rejects insecure cross-origin and malformed listener settings", () => {
    expect(() =>
      loadRuntimeConfig({
        ...productionEnvironment,
        FRONTEND_URL: "http://capital.example.test",
        PORT: "0",
      }),
    ).toThrow(/FRONTEND_URL[\s\S]*PORT/);
  });

  it("allows no-database local development without enabling production fallbacks", () => {
    const config = loadRuntimeConfig({ NODE_ENV: "development", PORT: "5002" });
    expect(config.production).toBe(false);
    expect(config.port).toBe(5002);
  });
});
