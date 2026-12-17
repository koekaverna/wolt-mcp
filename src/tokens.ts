import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOW_TO_SET_TOKEN, WoltApiError, WoltAuthError, redact, truncate } from "./errors.js";
import { logDebug, logError, logInfo } from "./log.js";
import { guardFetch } from "./net.js";

export type { FetchLike } from "./net.js";
import type { FetchLike } from "./net.js";

export interface TokenState {
  version: 1;
  refresh_token: string;
  access_token?: string;
  /** epoch ms */
  access_token_expires_at?: number;
  /** sha256 of the WOLT_REFRESH_TOKEN value this lineage was seeded from (never the token itself). */
  seed_hash?: string;
  /** how this session started */
  origin?: "env" | "magic_link";
  updated_at: string;
}

export interface TokenStoreOptions {
  stateDir: string;
  envRefreshToken: string | undefined;
  fetchImpl?: FetchLike;
  now?: () => number;
  provider?: "wolt" | "pedregal";
  pedregalClientId?: string;
  /** Refresh this long before the access token expires. */
  refreshMarginMs?: number;
  /** Headers for the magic-link exchange (docs 3.5). */
  language?: string;
  clientVersion?: string;
}

export type MagicLinkErrorKind = "invalid_or_used" | "second_factor_required" | "rate_limited" | "service_error";

export class MagicLinkError extends WoltAuthError {
  constructor(readonly kind: MagicLinkErrorKind, message: string, readonly status: number) {
    super(message);
    this.name = "MagicLinkError";
  }
}

const REQUEST_NEW_LINK =
  "Ask the user to request a NEW login email on wolt.com and paste the new link here WITHOUT opening it in a browser " +
  "(links are probably single-use: opening it logs the browser in and burns the link).";

/** Map a failed email_login exchange to a clear, token-free error (docs 3.5 error list). */
export function magicLinkError(status: number, text: string, secrets: string[]): MagicLinkError {
  let code: number | undefined;
  try {
    const b = JSON.parse(text) as { error_code?: unknown };
    if (typeof b.error_code === "number") code = b.error_code;
  } catch {
    /* not JSON */
  }
  if (code === 130) {
    return new MagicLinkError(
      "second_factor_required",
      "Wolt accepted the link but requires an additional verification step (access confirmation, error_code 130) that this server " +
        "does not implement. Log in on wolt.com in a browser instead and, if needed, import the session via WOLT_REFRESH_TOKEN (see README).",
      status,
    );
  }
  if (status === 429) return new MagicLinkError("rate_limited", "Wolt rate-limited the login (HTTP 429). Wait a few minutes before trying again.", status);
  if (status === 401 || status === 404 || code === 126 || code === 404) {
    return new MagicLinkError("invalid_or_used", `The login link is invalid, expired or already used (HTTP ${status}${code !== undefined ? `, error_code ${code}` : ""}). ${REQUEST_NEW_LINK}`, status);
  }
  return new MagicLinkError(
    "service_error",
    `Wolt login failed: POST authentication.wolt.com/v1/wauth2/access_token -> HTTP ${status}: ${truncate(redact(text, secrets), 300)}`,
    status,
  );
}

export const WOLT_TOKEN_URL = "https://authentication.wolt.com/v1/wauth2/access_token";
export const PEDREGAL_TOKEN_URL = "https://unified-gateway.dashapi.com/identity/v1/oauth/token";
// Observed access-token lifetime is 30 min (JWT exp - iat = 1800). Used only if neither expires_in nor JWT exp is available.
const DEFAULT_TTL_MS = 30 * 60 * 1000;

/**
 * Accepts the raw cookie value in any of the forms a user is likely to paste:
 *   abc-123            "abc-123"          %22abc-123%22
 */
export function normalizeRefreshToken(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let v = raw.trim();
  try {
    if (v.includes("%")) v = decodeURIComponent(v);
  } catch {
    /* keep as is */
  }
  v = v.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(v);
      if (typeof parsed === "string") v = parsed;
    } catch {
      v = v.slice(1, -1);
    }
  }
  v = v.trim();
  return v === "" ? undefined : v;
}

export function hashToken(t: string): string {
  return createHash("sha256").update(t).digest("hex");
}

function jwtExpMs(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (payload && typeof payload === "object" && "exp" in payload) {
      const exp = (payload as { exp: unknown }).exp;
      if (typeof exp === "number" && Number.isFinite(exp)) return exp * 1000;
    }
  } catch {
    /* not a JWT */
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** What tools need from a Wolt session, whatever stores it (local file in stdio mode, per-user DB row in HTTP mode). */
export interface WoltAuth {
  isConfigured(): Promise<boolean>;
  describe(): Promise<Record<string, unknown>>;
  getAccessToken(): Promise<string>;
  handleUnauthorized(rejectedToken: string): Promise<string>;
  /** values that must never appear in messages */
  secrets(): string[];
  loginWithMagicToken(token: string): Promise<void>;
  logout(): Promise<Record<string, unknown>>;
}

/** A successful Wolt token-endpoint answer. */
export interface WoltGrant {
  access: string;
  /** rotated refresh token (may be absent: keep the previous one) */
  refresh?: string;
  /** epoch ms */
  expiresAt: number;
}

const TOKEN_PATH = `${new URL(WOLT_TOKEN_URL).host}${new URL(WOLT_TOKEN_URL).pathname}`;

/** Parse {access_token, refresh_token, expires_in}. */
export function parseGrant(text: string, status: number, path: string, now: number): WoltGrant {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new WoltApiError(status, "POST", path, "response is not JSON");
  }
  const access = typeof body.access_token === "string" ? body.access_token : undefined;
  if (!access) throw new WoltApiError(status, "POST", path, `no access_token in response; keys: ${Object.keys(body).join(",")}`);
  const refresh = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined;
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : (jwtExpMs(access) ?? now + DEFAULT_TTL_MS);
  return { access, refresh, expiresAt };
}

/** Exchange a magic-link token (docs section 3.5). Errors are MagicLinkError (token-free). */
export async function requestMagicExchange(
  fetchImpl: FetchLike,
  token: string,
  opts: { language?: string; clientVersion?: string; now?: () => number },
  secrets: string[] = [],
): Promise<WoltGrant> {
  const form = new URLSearchParams({ grant_type: "email_login", audience: "wolt-com", token, capabilities: "access_confirmation" });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    Platform: "Web",
    "App-Language": opts.language ?? "en",
    ClientVersionNumber: opts.clientVersion ?? "1.16.158",
    "Client-Version": opts.clientVersion ?? "1.16.158",
  };
  logInfo("exchanging magic-link token for a session");
  const res = await fetchImpl(WOLT_TOKEN_URL, { method: "POST", headers, body: form.toString() });
  const text = await res.text();
  if (!res.ok) throw magicLinkError(res.status, text, [token, ...secrets]);
  const g = parseGrant(text, res.status, TOKEN_PATH, (opts.now ?? Date.now)());
  if (!g.refresh) throw new WoltApiError(res.status, "POST", TOKEN_PATH, "no refresh_token in the login response");
  return g;
}

/** Refresh a Wolt session (docs section 3.3). A rejected refresh token is a WoltAuthError with `deadHint` appended. */
export async function requestRefresh(
  fetchImpl: FetchLike,
  refreshToken: string,
  opts: { provider?: "wolt" | "pedregal"; pedregalClientId?: string; now?: () => number },
  secrets: string[],
  deadHint: string,
): Promise<WoltGrant> {
  const pedregal = opts.provider === "pedregal";
  const url = pedregal ? PEDREGAL_TOKEN_URL : WOLT_TOKEN_URL;
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (pedregal) {
    if (!opts.pedregalClientId) throw new WoltAuthError("WOLT_AUTH_PROVIDER=pedregal requires WOLT_PEDREGAL_CLIENT_ID (see README).");
    form.set("client_id", opts.pedregalClientId);
    headers["Pedregal-Brand"] = "wolt";
  }
  logDebug(`refreshing access token via ${new URL(url).host}`);
  const res = await fetchImpl(url, { method: "POST", headers, body: form.toString() });
  const text = await res.text();
  const path = `${new URL(url).host}${new URL(url).pathname}`;
  if (!res.ok) {
    const snippet = truncate(redact(text, secrets));
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
      throw new WoltAuthError(
        `Wolt rejected the refresh token (POST ${path} -> HTTP ${res.status}: ${snippet}). ` +
          `The session is dead (logged out, expired, or rotated by another client such as the browser). ${deadHint}`,
      );
    }
    throw new WoltApiError(res.status, "POST", path, snippet);
  }
  return parseGrant(text, res.status, path, (opts.now ?? Date.now)());
}

export class TokenStore implements WoltAuth {
  readonly statePath: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly marginMs: number;
  private readonly envToken: string | undefined;
  private state: TokenState | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private inflight: Promise<string> | null = null;

  constructor(private readonly opts: TokenStoreOptions) {
    this.statePath = join(opts.stateDir, "tokens.json");
    this.fetchImpl = guardFetch(opts.fetchImpl ?? ((input, init) => fetch(input, init)));
    this.now = opts.now ?? Date.now;
    this.marginMs = opts.refreshMarginMs ?? 60_000;
    this.envToken = normalizeRefreshToken(opts.envRefreshToken);
  }

  /** True if some refresh token is available (env or state file). */
  async isConfigured(): Promise<boolean> {
    await this.ensureLoaded();
    return this.state !== null;
  }

  /** Where the current refresh token came from; for status output only. */
  async describe(): Promise<{ configured: boolean; source: string; access_token_valid_for_s: number | null; state_file: string }> {
    await this.ensureLoaded();
    const exp = this.state?.access_token_expires_at;
    return {
      configured: this.state !== null,
      source:
        this.state === null
          ? "none"
          : this.state.updated_at === "seed"
            ? "WOLT_REFRESH_TOKEN (not yet refreshed)"
            : this.state.origin === "magic_link"
              ? "state file (magic-link login)"
              : "state file",
      access_token_valid_for_s: exp && this.state?.access_token ? Math.max(0, Math.round((exp - this.now()) / 1000)) : null,
      state_file: this.statePath,
    };
  }

  /** Returns a valid access token, refreshing lazily if missing or about to expire. */
  async getAccessToken(): Promise<string> {
    await this.ensureLoaded();
    const st = this.requireState();
    if (st.access_token && st.access_token_expires_at && st.access_token_expires_at - this.marginMs > this.now()) {
      return st.access_token;
    }
    return this.refresh();
  }

  /**
   * Called after a request authenticated with `rejectedToken` got 401.
   * Refreshes at most once per rejected token: if another caller already rotated, reuse its result.
   */
  async handleUnauthorized(rejectedToken: string): Promise<string> {
    await this.ensureLoaded();
    const st = this.requireState();
    if (this.inflight) return this.inflight;
    if (st.access_token && st.access_token !== rejectedToken) return st.access_token;
    // Mark the rejected token as expired so getAccessToken won't hand it out again.
    st.access_token_expires_at = 0;
    return this.refresh();
  }

  /** Secrets that must never be shown in error messages. */
  secrets(): string[] {
    const out: string[] = [];
    if (this.envToken) out.push(this.envToken);
    if (this.state?.refresh_token) out.push(this.state.refresh_token);
    if (this.state?.access_token) out.push(this.state.access_token);
    return out;
  }

  private requireState(): TokenState {
    if (!this.state) {
      throw new WoltAuthError(`This tool needs a logged-in Wolt session, and there is none. ${HOW_TO_SET_TOKEN}`);
    }
    return this.state;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loading) {
      this.loading = this.load().finally(() => {
        this.loading = null;
      });
    }
    await this.loading;
  }

  private async readStateFile(): Promise<TokenState | null> {
    let text: string;
    try {
      text = await readFile(this.statePath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    try {
      const parsed = JSON.parse(text) as Partial<TokenState>;
      if (typeof parsed.refresh_token === "string" && parsed.refresh_token) {
        return { version: 1, updated_at: "", ...parsed, refresh_token: parsed.refresh_token };
      }
      logError(`state file ${this.statePath} has no refresh_token; ignoring it`);
    } catch {
      logError(`state file ${this.statePath} is not valid JSON; ignoring it`);
    }
    return null;
  }

  private async load(): Promise<void> {
    const fromFile = await this.readStateFile();
    const envHash = this.envToken ? hashToken(this.envToken) : undefined;
    if (fromFile && (!envHash || fromFile.seed_hash === envHash)) {
      this.state = fromFile;
      logInfo(`using refresh token from state file ${this.statePath}`);
    } else if (this.envToken) {
      if (fromFile) logInfo("WOLT_REFRESH_TOKEN differs from the token the state file was seeded from; starting a new session from the env value");
      else logInfo("seeding session from WOLT_REFRESH_TOKEN");
      this.state = { version: 1, refresh_token: this.envToken, seed_hash: envHash, origin: "env", updated_at: "seed" };
    } else {
      this.state = null;
      logInfo("not logged in to Wolt; only anonymous tools will work until login_with_magic_link or WOLT_REFRESH_TOKEN");
    }
    this.loaded = true;
  }

  private refresh(): Promise<string> {
    if (!this.inflight) {
      this.inflight = this.doRefresh().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async doRefresh(): Promise<string> {
    const st = this.requireState();

    // Another process (second MCP instance) may have rotated the token already: adopt its result.
    const onDisk = await this.readStateFile().catch(() => null);
    if (onDisk && onDisk.seed_hash === st.seed_hash && onDisk.refresh_token !== st.refresh_token) {
      logInfo("state file has a newer refresh token (rotated by another process); adopting it");
      this.state = onDisk;
      if (onDisk.access_token && onDisk.access_token_expires_at && onDisk.access_token_expires_at - this.marginMs > this.now()) {
        return onDisk.access_token;
      }
    }
    const current = this.requireState();

    const grant = await requestRefresh(this.fetchImpl, current.refresh_token, { ...this.opts, now: this.now }, this.secrets(), HOW_TO_SET_TOKEN);
    if (!grant.refresh) logInfo("token response had no refresh_token; keeping the previous one");
    const access = await this.storeGrant(grant, current.refresh_token, current.seed_hash, current.origin);
    logInfo(`access token refreshed (valid ~${Math.round(((this.state?.access_token_expires_at ?? 0) - this.now()) / 60000)} min)`);
    return access;
  }

  /**
   * Parse a token-endpoint success body ({access_token, refresh_token, expires_in}), store it as the
   * current session and persist it. Shared by refresh and magic-link login.
   */
  private async storeGrant(g: WoltGrant, previousRefresh: string | undefined, seedHash: string | undefined, origin: TokenState["origin"]): Promise<string> {
    const refresh = g.refresh ?? previousRefresh;
    if (!refresh) throw new WoltApiError(200, "POST", TOKEN_PATH, "no refresh_token in response");
    const access = g.access;
    const expiresAt = g.expiresAt;
    this.state = {
      version: 1,
      refresh_token: refresh,
      access_token: access,
      access_token_expires_at: expiresAt,
      seed_hash: seedHash,
      origin,
      updated_at: new Date(this.now()).toISOString(),
    };
    try {
      await this.persist(this.state);
    } catch (e) {
      // The old refresh token is probably already invalid; the new one only lives in memory now.
      logError(`could not persist refresh token to ${this.statePath}: ${(e as Error).message}. ` +
        "The session will be lost when the server restarts.");
    }
    return access;
  }

  /**
   * Exchange a magic-link token (docs section 3.5) for a session and store it like a refresh result.
   * The stored session records the current WOLT_REFRESH_TOKEN hash as its seed, so that (now stale)
   * env value no longer overrides it; a *different* env value pasted later still wins.
   */
  async loginWithMagicToken(token: string): Promise<void> {
    await this.ensureLoaded();
    if (this.inflight) await this.inflight.catch(() => undefined);
    const grant = await requestMagicExchange(this.fetchImpl, token, { ...this.opts, now: this.now }, this.secrets());
    await this.storeGrant(grant, undefined, this.envToken ? hashToken(this.envToken) : undefined, "magic_link");
    logInfo("logged in via magic link; session stored");
  }

  /** Forget the local session: delete the state file. Does not call Wolt. */
  async logout(): Promise<{ deleted_state_file: boolean; env_token_set: boolean }> {
    if (this.inflight) await this.inflight.catch(() => undefined);
    let deleted = false;
    try {
      await unlink(this.statePath);
      deleted = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    this.state = null;
    this.loaded = true;
    // loaded stays true, so WOLT_REFRESH_TOKEN is not silently re-seeded in this process.
    logInfo("logged out locally (state file removed)");
    return { deleted_state_file: deleted, env_token_set: this.envToken !== undefined };
  }

  private async persist(state: TokenState): Promise<void> {
    await mkdir(this.opts.stateDir, { recursive: true });
    const tmp = `${this.statePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, this.statePath);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        // Windows: rename over a file another process has open can fail transiently.
        if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < 5) {
          await sleep(50 * (attempt + 1));
          continue;
        }
        await unlink(tmp).catch(() => undefined);
        throw e;
      }
    }
  }
}
