/**
 * The remote (Streamable HTTP + OAuth) variant of the server as an Express app. Kept free of process-level
 * concerns (env, listening, timers) so tests can drive it in-process.
 */
import type { NextFunction, Request, Response } from "express";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WoltClient } from "../client.js";
import type { Config } from "../config.js";
import { SERVER_INSTRUCTIONS } from "../instructions.js";
import { logError, logInfo } from "../log.js";
import { parseMagicLink } from "../magiclink.js";
import { type FetchLike, guardFetch } from "../net.js";
import { Catalog, WoltService } from "../service.js";
import { MagicLinkError, requestMagicExchange } from "../tokens.js";
import { registerTools } from "../tools.js";
import { safeEqual, sha256 } from "./crypto.js";
import { DEFAULT_REDIRECT_ALLOWLIST, type OAuthConfig, RedirectPolicy, WoltOAuthProvider } from "./oauth.js";
import { CostBudget, OutboundLimiter, toolCost } from "../limiter.js";
import { CSRF_COOKIE, renderLoginPage, renderMessagePage, securityHeaders } from "./pages.js";
import type { Store } from "./store.js";
import { HTTP_LOGIN_HINT, UserRegistry } from "./users.js";

export interface HttpAppConfig extends OAuthConfig {
  /** extra Host header names accepted besides the public host and loopback */
  allowedHosts?: string[];
  /** tool calls per user per minute */
  mcpPerMinute: number;
  /** sign-in form submissions per IP per 15 minutes */
  loginPer15Min: number;
  /** authorization requests per IP per 15 minutes */
  authorizePer15Min: number;
  /** token requests per IP per 15 minutes */
  tokenPer15Min: number;
  /** client registrations per IP per hour */
  registerPerHour: number;
  version: string;
  /** Express "trust proxy" value (validated by parseListenSettings); default "loopback" */
  trustProxy?: string;
  /** redirect URIs accepted at registration and authorization (default: Claude's documented callbacks) */
  redirectAllowlist?: string[];
  /** cap on registered clients (unused ones are swept to make room) */
  maxClients?: number;
  /** per-user budget of estimated Wolt lookups per minute (see toolCost); default 300 */
  costPerMinute?: number;
  /** process-wide outbound limit towards Wolt; defaults 4 concurrent, 120 ms spacing */
  outboundMaxInFlight?: number;
  outboundSpacingMs?: number;
}

export interface HttpAppDeps {
  store: Store;
  /** Wolt API settings (language, client version); location/token env values are ignored in HTTP mode */
  wolt: Config;
  fetchImpl?: FetchLike;
  now?: () => number;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const LOGIN_ERRORS: Record<string, string> = {
  invalid_or_used: "Ссылка недействительна, устарела или уже использована. Запросите новое письмо на wolt.com и вставьте новую ссылку, не открывая её.",
  second_factor_required:
    "Wolt принял ссылку, но просит дополнительное подтверждение входа (код 130). Этот сервер такое подтверждение пока не поддерживает. Попробуйте позже ещё раз с новой ссылкой.",
  rate_limited: "Wolt временно ограничил попытки входа. Подождите несколько минут и попробуйте с новой ссылкой.",
  service_error: "Wolt не смог обработать вход. Попробуйте ещё раз позже.",
};

export function createHttpApp(cfg: HttpAppConfig, deps: HttpAppDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const fetchImpl = guardFetch(deps.fetchImpl ?? ((i, init) => fetch(i, init)));
  // HTTP mode: no server-wide location or token from the operator's environment leaks to other users.
  const wolt: Config = { ...deps.wolt, defaultLat: undefined, defaultLon: undefined, refreshToken: undefined };
  const policy = new RedirectPolicy(cfg.redirectAllowlist ?? DEFAULT_REDIRECT_ALLOWLIST);
  const provider = new WoltOAuthProvider(store, cfg, now, policy, cfg.maxClients ?? 10_000);
  const registry = new UserRegistry(store, fetchImpl);
  const catalog = new Catalog();
  // One outbound limiter for the whole process: every per-request WoltClient shares it.
  const limiter = new OutboundLimiter(cfg.outboundMaxInFlight ?? 4, cfg.outboundSpacingMs ?? 120);
  const budget = new CostBudget(cfg.costPerMinute ?? 300, now);

  const app = createMcpExpressApp({ host: "127.0.0.1", allowedHosts: [cfg.issuer.hostname, "localhost", "127.0.0.1", ...(cfg.allowedHosts ?? [])] });
  app.disable("x-powered-by");
  // X-Forwarded-For is believed only from the reverse proxy (loopback on the host, the Docker gateway in a container);
  // Express takes the right-most untrusted address, so a client cannot choose its rate-limit key by sending the header.
  app.set("trust proxy", cfg.trustProxy ?? "loopback");
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  app.get("/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, version: cfg.version });
  });

  // RFC 8414 metadata, extended with RFC 9207 (we add `iss` to authorization responses).
  const baseMetadata = createOAuthMetadata({ provider, issuerUrl: cfg.issuer });
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({ ...baseMetadata, authorization_response_iss_parameter_supported: true });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: cfg.issuer,
      resourceServerUrl: cfg.resource,
      resourceName: "Wolt (unofficial MCP server)",
      authorizationOptions: { rateLimit: { windowMs: 15 * 60_000, limit: cfg.authorizePer15Min } },
      tokenOptions: { rateLimit: { windowMs: 15 * 60_000, limit: cfg.tokenPer15Min } },
      clientRegistrationOptions: { rateLimit: { windowMs: 60 * 60_000, limit: cfg.registerPerHour }, clientSecretExpirySeconds: 0 },
      revocationOptions: { rateLimit: { windowMs: 15 * 60_000, limit: cfg.tokenPer15Min } },
    }),
  );

  // ---------------------------------------------------------------- sign-in form

  const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: cfg.loginPer15Min, standardHeaders: true, legacyHeaders: false });
  app.post("/login", loginLimiter, express.urlencoded({ extended: false, limit: "8kb", parameterLimit: 10 }), async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pendingId = typeof body.pending === "string" ? body.pending : "";
    const csrf = typeof body.csrf === "string" ? body.csrf : "";
    const link = typeof body.link === "string" ? body.link : "";
    const pending = pendingId ? store.getPending(pendingId) : undefined;
    if (!pending) {
      renderMessagePage(res, 400, "Запрос на вход устарел", "Начните подключение заново в Claude (или другом MCP-клиенте).");
      return;
    }
    const cookie = parseCookies(req.headers.cookie)[CSRF_COOKIE] ?? "";
    if (!csrf || !cookie || !safeEqual(cookie, csrf) || !safeEqual(sha256(csrf), pending.csrfHash)) {
      renderMessagePage(res, 403, "Проверка формы не прошла", "Откройте страницу входа заново из Claude и не открывайте её в другом браузере.");
      return;
    }
    const again = (error: string, status = 400) =>
      renderLoginPage(res, { pendingId, csrf, redirectUri: pending.redirectUri, secureCookies: cfg.secureCookies, error }, status);

    let token: string;
    try {
      token = parseMagicLink(link).token;
    } catch (e) {
      again((e as Error).message);
      return;
    }
    try {
      const grant = await requestMagicExchange(fetchImpl, token, { language: wolt.language, clientVersion: wolt.clientVersion, now });
      const userId = await woltUserId(fetchImpl, grant.access, wolt);
      if (!userId) {
        again("Вход в Wolt прошёл, но сервер не смог узнать ваш аккаунт. Попробуйте позже с новой ссылкой.", 502);
        return;
      }
      store.upsertUser(userId);
      store.saveWoltSession(userId, { refresh: grant.refresh!, access: grant.access, expiresAt: grant.expiresAt });
      registry.forget(userId);
      const redirect = provider.completeAuthorization(pendingId, userId);
      res.clearCookie(CSRF_COOKIE, { path: "/login" });
      logInfo(`sign-in completed (user ${sha256(userId).slice(0, 8)})`);
      securityHeaders(res, [new URL(pending.redirectUri).origin]);
      res.redirect(303, redirect);
    } catch (e) {
      if (e instanceof MagicLinkError) {
        again(LOGIN_ERRORS[e.kind] ?? LOGIN_ERRORS.service_error!, e.kind === "rate_limited" ? 429 : 400);
      } else {
        logError(`sign-in failed: ${(e as Error).name}`);
        again(LOGIN_ERRORS.service_error!, 502);
      }
    }
  });

  // ---------------------------------------------------------------- MCP endpoint (stateless Streamable HTTP)

  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(cfg.resource);
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl, expectedResource: cfg.resource });
  const userLimiter = rateLimit({
    windowMs: 60_000,
    limit: cfg.mcpPerMinute,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => `u:${String((req as Request & { auth?: { extra?: { userId?: unknown } } }).auth?.extra?.userId ?? "anon")}`,
    message: { jsonrpc: "2.0", error: { code: -32000, message: "Too many requests for this account; wait a minute." }, id: null },
  });
  const mcpPath = cfg.resource.pathname;

  // Weighted per-user budget: a compare_venues over 30 lines x 5 stores costs ~155 units, a get_menu 1.
  const costLimiter = (req: Request, res: Response, next: NextFunction) => {
    const userId = String((req as Request & { auth?: { extra?: { userId?: unknown } } }).auth?.extra?.userId ?? "anon");
    const wait = req.method === "POST" ? budget.take(userId, toolCost(req.body)) : 0;
    if (wait > 0) {
      res.status(429).set("Retry-After", String(wait)).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: `This account used its Wolt lookup budget for now (big list comparisons cost more); retry in about ${wait} s.` },
        id: null,
      });
      return;
    }
    next();
  };

  app.all(mcpPath, bearer, userLimiter, costLimiter, async (req: Request, res: Response) => {
    if (req.method !== "POST") {
      res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)" }, id: null });
      return;
    }
    const userId = String((req as Request & { auth?: { extra?: { userId?: unknown } } }).auth?.extra?.userId ?? "");
    if (!userId) {
      res.status(401).json({ error: "invalid_token" });
      return;
    }
    const ctx = registry.get(userId);
    const client = new WoltClient(wolt, ctx.auth, fetchImpl, limiter);
    const svc = new WoltService(client, wolt, { catalog, prefs: ctx.prefs, writtenBaskets: ctx.writtenBaskets });
    const server = new McpServer({ name: "wolt-mcp", version: cfg.version }, { instructions: SERVER_INSTRUCTIONS });
    registerTools(server, svc, ctx.auth, {
      mode: "http",
      loginHint: HTTP_LOGIN_HINT,
      disconnect: async () => {
        const r = store.deleteUser(userId);
        registry.forget(userId);
        logInfo(`user disconnected (user ${sha256(userId).slice(0, 8)})`);
        return { revoked_grants: r.grants, deleted: ["Wolt session", "preferences", "connector tokens"] };
      },
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      logError(`mcp request failed: ${(e as Error).name}`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not_found" });
  });
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 500;
    if (status >= 500) logError(`http error: ${(err as Error).name}`);
    res.status(status).json({ error: status === 413 ? "request_too_large" : status < 500 ? "bad_request" : "server_error" });
  });

  return { app, provider, registry, catalog, limiter, budget };
}

/** The Wolt account id behind an access token (GET /v1/user/me), used as the connector's user identity. */
async function woltUserId(fetchImpl: FetchLike, accessToken: string, wolt: Config): Promise<string | undefined> {
  const res = await fetchImpl("https://restaurant-api.wolt.com/v1/user/me", {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json", Platform: "Web", "App-Language": wolt.language, "Client-Version": wolt.clientVersion },
  });
  if (!res.ok) return undefined;
  const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  const u = (body?.user ?? body) as Record<string, unknown> | undefined;
  const raw = u?._id ?? u?.id;
  const id = typeof raw === "string" ? raw : typeof (raw as { $oid?: unknown })?.$oid === "string" ? (raw as { $oid: string }).$oid : undefined;
  return id && /^[A-Za-z0-9_-]{6,64}$/.test(id) ? `wolt:${id}` : undefined;
}
