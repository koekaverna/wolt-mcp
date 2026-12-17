#!/usr/bin/env node
/**
 * Remote variant: Streamable HTTP + OAuth on 127.0.0.1, meant to sit behind a TLS reverse proxy (Caddy).
 *   npm run start:http        (reads ./.env if present)
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { SecretBox } from "./http/crypto.js";
import { createHttpApp } from "./http/app.js";
import { RedirectPolicy } from "./http/oauth.js";
import { parseListenSettings } from "./http/settings.js";
import { Store } from "./http/store.js";
import { logError, logInfo } from "./log.js";

const VERSION = "0.2.1";

function intEnv(name: string, def: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
}

function main(): void {
  const envFile = resolve(process.env.WOLT_MCP_ENV_FILE ?? ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
  if (major < 22 || (major === 22 && minor < 13)) throw new Error("HTTP mode needs Node.js >= 22.13 (built-in node:sqlite)");

  const publicUrl = process.env.WOLT_MCP_PUBLIC_URL;
  if (!publicUrl) throw new Error("WOLT_MCP_PUBLIC_URL is required (e.g. https://example.com)");
  const issuer = new URL(publicUrl);
  if (issuer.pathname !== "/" || issuer.search || issuer.hash) throw new Error("WOLT_MCP_PUBLIC_URL must be an origin without path, e.g. https://example.com");
  const resource = new URL("/mcp", issuer);

  const inContainer = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
  const { host, port, trustProxy } = parseListenSettings(process.env, { inContainer });

  const dataDir = resolve(process.env.WOLT_MCP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "wolt-mcp-http"));
  const { box, source } = SecretBox.load(dataDir, process.env.WOLT_MCP_KEY, process.env.WOLT_MCP_KEY_FILE || undefined);
  const store = new Store(join(dataDir, "wolt-mcp.sqlite"), box);

  // Redirect URIs (comma-separated) the server may send codes to; default = Claude's documented callbacks.
  const redirectAllowlist = process.env.WOLT_MCP_REDIRECT_URIS?.split(",").map((x) => x.trim()).filter(Boolean);
  if (redirectAllowlist?.length) new RedirectPolicy(redirectAllowlist); // validate now: fail at startup, not at sign-in

  const refreshTtlMs =intEnv("WOLT_MCP_REFRESH_TTL_DAYS", 30) * 24 * 60 * 60_000;
  const { app } = createHttpApp(
    {
      issuer,
      resource,
      accessTtlMs: intEnv("WOLT_MCP_ACCESS_TTL_SECONDS", 3600) * 1000,
      refreshTtlMs,
      codeTtlMs: 5 * 60_000,
      pendingTtlMs: 15 * 60_000,
      secureCookies: issuer.protocol === "https:",
      mcpPerMinute: intEnv("WOLT_MCP_CALLS_PER_MINUTE", 60),
      loginPer15Min: intEnv("WOLT_MCP_LOGINS_PER_15MIN", 20),
      authorizePer15Min: 60,
      tokenPer15Min: 120,
      registerPerHour: 20,
      version: VERSION,
      trustProxy,
      redirectAllowlist: redirectAllowlist?.length ? redirectAllowlist : undefined,
      costPerMinute: intEnv("WOLT_MCP_COST_PER_MINUTE", 300),
    },
    { store, wolt: loadConfig() },
  );

  const sweep = setInterval(() => {
    try {
      store.sweep(refreshTtlMs);
    } catch (e) {
      logError(`sweep failed: ${(e as Error).message}`);
    }
  }, 10 * 60_000);
  sweep.unref();

  const server = app.listen(port, host, () => {
    logInfo(`HTTP server listening on http://${host}:${port} for ${issuer.origin} (MCP endpoint ${resource.href}); data dir ${dataDir}; key from ${source}; trusting proxy headers from ${trustProxy}`);
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;
  const stop = (sig: string) => {
    logInfo(`${sig}: shutting down`);
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

try {
  main();
} catch (e) {
  logError(`fatal: ${(e as Error).message}`);
  process.exit(1);
}
