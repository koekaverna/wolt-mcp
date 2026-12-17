import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  refreshToken: string | undefined;
  stateDir: string;
  defaultLat: number | undefined;
  defaultLon: number | undefined;
  language: string;
  /** "wolt" (default, authentication.wolt.com) or "pedregal" (unified-gateway.dashapi.com). */
  authProvider: "wolt" | "pedregal";
  pedregalClientId: string | undefined;
  clientVersion: string;
}

function num(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function nonEmpty(v: string | undefined): string | undefined {
  return v && v.trim() !== "" ? v.trim() : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    refreshToken: nonEmpty(env.WOLT_REFRESH_TOKEN),
    stateDir: nonEmpty(env.WOLT_STATE_DIR) ?? join(homedir(), ".wolt-mcp"),
    defaultLat: num(env.WOLT_LAT),
    defaultLon: num(env.WOLT_LON),
    language: nonEmpty(env.WOLT_LANGUAGE) ?? "en",
    authProvider: env.WOLT_AUTH_PROVIDER?.toLowerCase() === "pedregal" ? "pedregal" : "wolt",
    pedregalClientId: nonEmpty(env.WOLT_PEDREGAL_CLIENT_ID),
    clientVersion: nonEmpty(env.WOLT_CLIENT_VERSION) ?? "1.16.158",
  };
}
