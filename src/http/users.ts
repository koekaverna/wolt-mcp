/**
 * Per-user state for HTTP mode: the Wolt session (encrypted in the store, refreshed single-flight per user),
 * preferences, and the short-lived basket write memory. One UserContext object per user is cached so that
 * concurrent requests of the same user share one in-flight refresh.
 */
import { WoltAuthError } from "../errors.js";
import { logInfo } from "../log.js";
import type { FetchLike } from "../net.js";
import type { Preferences } from "../prefs.js";
import type { PrefsLike, WrittenBaskets } from "../service.js";
import type { Favourite } from "../shopping.js";
import { type WoltAuth, requestRefresh } from "../tokens.js";
import type { Store } from "./store.js";

export const HTTP_LOGIN_HINT =
  "The Wolt session behind this connector is missing or has expired. Disconnect and reconnect the Wolt connector in Claude " +
  "(Settings -> Connectors) and log in again with a fresh link from Wolt's login email.";

const MARGIN_MS = 60_000;

export class DbWoltSession implements WoltAuth {
  private inflight: Promise<string> | null = null;
  private known: { access?: string; refresh?: string } = {};

  constructor(
    private readonly userId: string,
    private readonly store: Store,
    private readonly fetchImpl: FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  async isConfigured(): Promise<boolean> {
    return this.store.getWoltSession(this.userId) !== undefined;
  }

  async describe(): Promise<Record<string, unknown>> {
    const s = this.store.getWoltSession(this.userId);
    return {
      configured: !!s,
      source: "connector (Wolt session stored encrypted on the server)",
      access_token_valid_for_s: s?.access && s.expiresAt ? Math.max(0, Math.round((s.expiresAt - this.now()) / 1000)) : null,
    };
  }

  async getAccessToken(): Promise<string> {
    const s = this.require();
    if (s.access && s.expiresAt && s.expiresAt - MARGIN_MS > this.now()) {
      this.known.access = s.access;
      return s.access;
    }
    return this.refresh();
  }

  async handleUnauthorized(rejected: string): Promise<string> {
    if (this.inflight) return this.inflight;
    const s = this.require();
    if (s.access && s.access !== rejected && s.expiresAt && s.expiresAt > this.now()) return s.access;
    if (!this.store.updateWoltSession(this.userId, { ...s, expiresAt: 0 })) throw new WoltAuthError(`The Wolt session is gone. ${HTTP_LOGIN_HINT}`);
    return this.refresh();
  }

  secrets(): string[] {
    return [this.known.access, this.known.refresh].filter((x): x is string => !!x);
  }

  async loginWithMagicToken(): Promise<void> {
    throw new WoltAuthError("In connector mode the login happens on the connector's sign-in page, not through a tool.");
  }

  async logout(): Promise<Record<string, unknown>> {
    throw new WoltAuthError("Use the logout tool (disconnect) instead.");
  }

  private require() {
    const s = this.store.getWoltSession(this.userId);
    if (!s) throw new WoltAuthError(`This tool needs a logged-in Wolt session, and there is none. ${HTTP_LOGIN_HINT}`);
    this.known.refresh = s.refresh;
    return s;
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
    const s = this.require();
    try {
      const g = await requestRefresh(this.fetchImpl, s.refresh, { now: this.now }, this.secrets(), HTTP_LOGIN_HINT);
      const next = { refresh: g.refresh ?? s.refresh, access: g.access, expiresAt: g.expiresAt };
      // update-only: if the user disconnected meanwhile, the session stays deleted
      if (!this.store.updateWoltSession(this.userId, next)) throw new WoltAuthError(`The Wolt session was removed (disconnected). ${HTTP_LOGIN_HINT}`);
      this.known = { access: next.access, refresh: next.refresh };
      logInfo("refreshed a user's Wolt session");
      return g.access;
    } catch (e) {
      // Refresh token rejected: the session is dead; drop it so the next call explains how to reconnect.
      if (e instanceof WoltAuthError) this.store.deleteWoltSession(this.userId);
      throw e;
    }
  }
}

export class DbPrefs implements PrefsLike {
  constructor(
    private readonly userId: string,
    private readonly store: Store,
  ) {}

  get(): Preferences {
    const p = this.store.getPrefs(this.userId);
    return { version: 1, favourites: p?.favourites ?? {}, avoid: p?.avoid ?? [], default_address: p?.default_address };
  }

  favouritesFor(venueSlug: string): Favourite[] {
    return this.get().favourites[venueSlug] ?? [];
  }

  update(fn: (p: Preferences) => void): Preferences {
    const next = JSON.parse(JSON.stringify(this.get())) as Preferences;
    fn(next);
    next.avoid = [...new Set(next.avoid.map((a) => a.trim().toLowerCase()).filter(Boolean))];
    for (const [k, v] of Object.entries(next.favourites)) if (!v.length) delete next.favourites[k];
    if (!this.store.savePrefs(this.userId, next)) throw new WoltAuthError(`This connector account no longer exists (disconnected). ${HTTP_LOGIN_HINT}`);
    return next;
  }
}

export interface UserContext {
  userId: string;
  auth: DbWoltSession;
  prefs: DbPrefs;
  writtenBaskets: WrittenBaskets;
}

export class UserRegistry {
  private readonly cache = new Map<string, UserContext>();

  constructor(
    private readonly store: Store,
    private readonly fetchImpl: FetchLike,
    private readonly max = 500,
  ) {}

  get(userId: string): UserContext {
    let c = this.cache.get(userId);
    if (c) {
      // keep recently used users at the end (LRU order)
      this.cache.delete(userId);
      this.cache.set(userId, c);
      return c;
    }
    c = { userId, auth: new DbWoltSession(userId, this.store, this.fetchImpl), prefs: new DbPrefs(userId, this.store), writtenBaskets: new Map() };
    this.cache.set(userId, c);
    if (this.cache.size > this.max) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return c;
  }

  forget(userId: string): void {
    this.cache.delete(userId);
  }
}
