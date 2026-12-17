/**
 * The server's own OAuth 2.1 authorization server (for MCP clients such as Claude), built on the SDK's
 * OAuthServerProvider interface. Identity = the Wolt account: the authorization page asks for the login link
 * from Wolt's email, exchanges it, and binds the issued tokens to that Wolt user.
 */
import { randomUUID } from "node:crypto";
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { logInfo, quoteForLog } from "../log.js";
import { newToken, sha256 } from "./crypto.js";
import { renderLoginPage, renderMessagePage } from "./pages.js";
import type { Store } from "./store.js";

export interface OAuthConfig {
  /** issuer, e.g. https://example.com */
  issuer: URL;
  /** the MCP endpoint = the RFC 8707 resource, e.g. https://example.com/mcp */
  resource: URL;
  accessTtlMs: number;
  refreshTtlMs: number;
  codeTtlMs: number;
  pendingTtlMs: number;
  /** cookie Secure flag (true behind HTTPS) */
  secureCookies: boolean;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Redirect URIs Claude uses, per https://claude.com/docs/connectors/building/authentication.md ("Callback URLs"):
 * the hosted apps (claude.ai web, Desktop, mobile, Cowork) use exactly https://claude.ai/api/mcp/auth_callback;
 * Claude Code uses a loopback redirect on an ephemeral port and declares http://localhost/callback and
 * http://127.0.0.1/callback, to be matched with the port ignored.
 */
export const DEFAULT_REDIRECT_ALLOWLIST = ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback", "http://127.0.0.1/callback"];

/**
 * The only redirect URIs this server will ever send a user (and an authorization code) to. https entries match
 * exactly; http entries must be loopback without a port and match any port (RFC 8252 7.3). Applied at registration,
 * when loading stored clients (older registrations outside the list stop working) and again at authorize.
 */
export class RedirectPolicy {
  private readonly exact = new Set<string>();
  private readonly loopback = new Set<string>();

  constructor(entries: string[] = DEFAULT_REDIRECT_ALLOWLIST) {
    if (entries.length === 0) throw new Error("the redirect URI allowlist is empty");
    for (const raw of entries) {
      let u: URL;
      try {
        u = new URL(raw);
      } catch {
        throw new Error(`redirect allowlist entry is not a URL: ${raw}`);
      }
      if (u.hash || u.username || u.password) throw new Error(`redirect allowlist entry must not have a fragment or credentials: ${raw}`);
      if (u.protocol === "https:") this.exact.add(u.href);
      else if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) {
        if (u.port) throw new Error(`loopback allowlist entries match any port; drop the port: ${raw}`);
        this.loopback.add(`${u.hostname}${u.pathname}${u.search}`);
      } else throw new Error(`redirect allowlist entries must be https, or http on a loopback host: ${raw}`);
    }
  }

  static fromEnv(value: string | undefined): RedirectPolicy {
    const list = value?.split(",").map((x) => x.trim()).filter(Boolean);
    return new RedirectPolicy(list?.length ? list : DEFAULT_REDIRECT_ALLOWLIST);
  }

  /** undefined when allowed, else the reason. */
  check(raw: string): string | undefined {
    if (raw.length > 512) return "redirect_uri too long";
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return "redirect_uri is not a URL";
    }
    if (u.hash) return "redirect_uri must not contain a fragment";
    if (u.username || u.password) return "redirect_uri must not contain credentials";
    if (u.protocol === "https:" && u.href === raw && this.exact.has(u.href)) return undefined;
    if (u.protocol === "http:" && LOOPBACK.has(u.hostname) && this.loopback.has(`${u.hostname}${u.pathname}${u.search}`)) return undefined;
    return "redirect_uri is not one this server accepts (only Claude's callback URLs)";
  }

  allows(raw: string): boolean {
    return this.check(raw) === undefined;
  }
}

/** RFC 8707 canonical comparison: scheme/host case-insensitive, no fragment, trailing slash ignored. */
export function sameResource(a: string | URL, b: string | URL): boolean {
  const norm = (x: string | URL) => {
    const u = new URL(String(x));
    u.hash = "";
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/$/, "")}${u.search}`;
  };
  try {
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

export class ClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private readonly store: Store,
    readonly policy: RedirectPolicy = new RedirectPolicy(),
    private readonly maxClients = 10_000,
  ) {}

  /** Stored clients are re-checked against the current allowlist: disallowed redirect URIs are dropped, and a client left with none does not exist. */
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    return this.getAllowedClient(clientId);
  }

  getAllowedClient(clientId: string): OAuthClientInformationFull | undefined {
    if (clientId.length > 200) return undefined;
    const c = this.store.getClient(clientId);
    if (!c) return undefined;
    const redirect_uris = (c.redirect_uris ?? []).map(String).filter((u) => this.policy.allows(u));
    return redirect_uris.length ? { ...c, redirect_uris } : undefined;
  }

  async registerClient(client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">): Promise<OAuthClientInformationFull> {
    const full = client as OAuthClientInformationFull;
    const uris = (full.redirect_uris ?? []).map(String);
    if (uris.length === 0 || uris.length > 5) throw new InvalidClientMetadataError("1-5 redirect_uris required");
    for (const u of uris) {
      const problem = this.policy.check(u);
      if (problem) throw new InvalidClientMetadataError(problem);
    }
    const grants = full.grant_types ?? ["authorization_code", "refresh_token"];
    if (grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) throw new InvalidClientMetadataError("only authorization_code and refresh_token grants are supported");
    const responseTypes = full.response_types ?? ["code"];
    if (responseTypes.some((r) => r !== "code")) throw new InvalidClientMetadataError("only the code response type is supported");
    if ((full.client_name?.length ?? 0) > 200) throw new InvalidClientMetadataError("client_name too long");
    if (this.store.countClients() >= this.maxClients) {
      // make room first: unused registrations older than an hour
      this.store.sweepClients(60 * 60_000);
      if (this.store.countClients() >= this.maxClients) throw new InvalidClientMetadataError("registration temporarily closed (too many clients)");
    }
    // Persist only what the server uses (no jwks, contacts, software_statement, logo/policy URLs, ...).
    const stored: OAuthClientInformationFull = {
      client_id: full.client_id,
      client_id_issued_at: full.client_id_issued_at,
      ...(full.client_secret ? { client_secret: full.client_secret, client_secret_expires_at: full.client_secret_expires_at } : {}),
      redirect_uris: uris,
      grant_types: grants,
      response_types: responseTypes,
      token_endpoint_auth_method: full.token_endpoint_auth_method,
      ...(full.client_name ? { client_name: full.client_name.slice(0, 100) } : {}),
    };
    this.store.saveClient(stored);
    logInfo(`registered OAuth client ${quoteForLog(stored.client_id)} (name ${quoteForLog(stored.client_name ?? "-", 40)})`);
    return stored;
  }
}

export class WoltOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: ClientsStore;

  constructor(
    private readonly store: Store,
    private readonly cfg: OAuthConfig,
    private readonly now: () => number = Date.now,
    policy: RedirectPolicy = new RedirectPolicy(),
    maxClients = 10_000,
  ) {
    this.clientsStore = new ClientsStore(store, policy, maxClients);
  }

  /** GET/POST /authorize (validated by the SDK: client, redirect_uri, S256 PKCE): show the login page. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && !sameResource(params.resource, this.cfg.resource)) {
      throw new InvalidTargetError(`unknown resource; this server only issues tokens for ${this.cfg.resource.href}`);
    }
    // The SDK already matched redirect_uri against the (allowlist-filtered) client; check again so that no code path
    // can show a sign-in page whose result would go anywhere else.
    if (!this.clientsStore.policy.allows(params.redirectUri)) {
      renderMessagePage(res, 400, "Неизвестный адрес возврата", "Этот сервер подключается только к Claude.");
      return;
    }
    const id = randomUUID();
    const csrf = newToken("");
    this.store.savePending({
      id,
      csrfHash: sha256(csrf),
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes ?? [],
      resource: params.resource?.href,
      expiresAt: this.now() + this.cfg.pendingTtlMs,
    });
    renderLoginPage(res, {
      pendingId: id,
      csrf,
      redirectUri: params.redirectUri,
      secureCookies: this.cfg.secureCookies,
    });
  }

  /** After a successful login: issue the authorization code and build the redirect back to the client. */
  completeAuthorization(pendingId: string, userId: string): string {
    const p = this.store.getPending(pendingId);
    if (!p) throw new InvalidRequestError("authorization request expired");
    this.store.deletePending(pendingId);
    const code = newToken("wmcp_ac_");
    this.store.saveCode(code, {
      clientId: p.clientId,
      userId,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      resource: p.resource,
      scopes: p.scopes,
      expiresAt: this.now() + this.cfg.codeTtlMs,
    });
    const u = new URL(p.redirectUri);
    u.searchParams.set("code", code);
    if (p.state !== undefined) u.searchParams.set("state", p.state);
    u.searchParams.set("iss", this.cfg.issuer.href); // RFC 9207
    return u.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = this.store.peekCode(code);
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError("invalid or expired authorization code");
    return c.codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const c = this.store.consumeCode(code);
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError("invalid or expired authorization code");
    if (redirectUri !== undefined && redirectUri !== c.redirectUri) throw new InvalidGrantError("redirect_uri does not match the authorization request");
    const res = resource?.href ?? c.resource ?? this.cfg.resource.href;
    if (!sameResource(res, this.cfg.resource) || (c.resource && !sameResource(res, c.resource))) throw new InvalidTargetError("resource does not match");
    if (!this.store.getWoltSession(c.userId)) throw new InvalidGrantError("the Wolt session for this login is gone; sign in again");
    const grantId = randomUUID();
    this.store.createGrant(grantId, client.client_id, c.userId);
    return this.issue(grantId, client.client_id, c.userId, c.scopes, this.cfg.resource.href);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const t = this.store.getToken(refreshToken);
    if (!t || t.kind !== "refresh") {
      const used = this.store.usedRefresh(refreshToken);
      // Reuse of a rotated refresh token: likely theft (OAuth 2.1 4.3.1). Revoke the whole grant, unless it is
      // a near-simultaneous duplicate of a legitimate refresh (a client retry).
      if (used && this.now() - used.usedAt > 10_000) {
        this.store.revokeGrant(used.grantId);
        logInfo("refresh token reuse detected; grant revoked");
      }
      throw new InvalidGrantError("invalid or expired refresh token");
    }
    if (t.clientId !== client.client_id) throw new InvalidGrantError("refresh token was issued to another client");
    if (resource && !sameResource(resource, this.cfg.resource)) throw new InvalidTargetError("resource does not match");
    if (!this.store.getWoltSession(t.userId)) {
      this.store.revokeGrant(t.grantId);
      throw new InvalidGrantError("the Wolt session behind this connection has ended; reconnect");
    }
    if (!this.store.consumeRefresh(refreshToken, t.grantId)) throw new InvalidGrantError("invalid or expired refresh token");
    return this.issue(t.grantId, t.clientId, t.userId, t.scopes, this.cfg.resource.href);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const t = this.store.getToken(token);
    if (!t || t.kind !== "access") throw new InvalidTokenError("invalid or expired access token");
    if (!this.clientsStore.getAllowedClient(t.clientId)) throw new InvalidTokenError("the client this token was issued to is no longer accepted");
    return {
      token,
      clientId: t.clientId,
      scopes: t.scopes,
      expiresAt: Math.floor(t.expiresAt / 1000),
      resource: t.resource ? new URL(t.resource) : undefined,
      extra: { userId: t.userId },
    };
  }

  /** RFC 7009: unknown tokens are ignored. Revoking a refresh token ends its grant; the last grant ends the Wolt session. */
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const t = this.store.getToken(request.token);
    if (!t || t.clientId !== client.client_id) return;
    if (t.kind === "access") {
      this.store.deleteToken(request.token);
      return;
    }
    const { userId, remaining } = this.store.revokeGrant(t.grantId);
    if (userId && remaining === 0) this.store.deleteWoltSession(userId);
    logInfo("connector grant revoked");
  }

  private issue(grantId: string, clientId: string, userId: string, scopes: string[], resource: string): OAuthTokens {
    const access = newToken("wmcp_at_");
    const refresh = newToken("wmcp_rt_");
    const t = this.now();
    this.store.saveToken(access, { kind: "access", grantId, clientId, userId, scopes, resource, expiresAt: t + this.cfg.accessTtlMs });
    this.store.saveToken(refresh, { kind: "refresh", grantId, clientId, userId, scopes, resource, expiresAt: t + this.cfg.refreshTtlMs });
    this.store.upsertUser(userId);
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(this.cfg.accessTtlMs / 1000),
      refresh_token: refresh,
      scope: scopes.length ? scopes.join(" ") : undefined,
    };
  }
}
