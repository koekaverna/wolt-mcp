#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WoltClient } from "./client.js";
import { loadConfig } from "./config.js";
import { logError, logInfo } from "./log.js";
import { WoltService } from "./service.js";
import { TokenStore } from "./tokens.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { registerTools } from "./tools.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const tokens = new TokenStore({
    stateDir: cfg.stateDir,
    envRefreshToken: cfg.refreshToken,
    provider: cfg.authProvider,
    pedregalClientId: cfg.pedregalClientId,
    language: cfg.language,
    clientVersion: cfg.clientVersion,
  });
  const client = new WoltClient(cfg, tokens);
  const svc = new WoltService(client, cfg);

  const server = new McpServer(
    { name: "wolt-mcp", version: "0.1.0" },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  registerTools(server, svc, tokens);

  await server.connect(new StdioServerTransport());
  logInfo(`ready (default location: ${cfg.defaultLat ?? "-"}, ${cfg.defaultLon ?? "-"}; auth: ${(await tokens.isConfigured()) ? "configured" : "none"})`);
}

main().catch((e: unknown) => {
  logError(`fatal: ${(e as Error).stack ?? String(e)}`);
  process.exit(1);
});
