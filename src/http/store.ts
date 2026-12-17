/**
 * Persistent state of the HTTP server in one SQLite file (node:sqlite, built into Node >= 22.13, no native build).
 * Wolt sessions and client records are encrypted (AES-GCM, row-bound AAD); connector tokens and authorization
 * codes are stored only as SHA-256 hashes.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Preferences } from "../prefs.js";
import { type SecretBox, sha256 } from "./crypto.js";

export interface WoltSessionRecord {
  refresh: string;
  access?: string;
  /** epoch ms */
  expiresAt?: number;
}

export interface PendingAuth {
  id: string;
  csrfHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

export interface CodeRecord {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  resource?: string;
  scopes: string[];
  expiresAt: number;
}

export interface TokenRecord {
  kind: "access" | "refresh";
  grantId: string;
  clientId: string;
  userId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

const SCHEMA = `
create table if not exists meta (k text primary key, v text not null);
create table if not exists clients (client_id text primary key, info_enc text not null, created_at integer not null);
create table if not exists users (user_id text primary key, created_at integer not null, last_seen_at integer not null);
create table if not exists wolt_sessions (user_id text primary key, blob_enc text not null, updated_at integer not null);
create table if not exists prefs (user_id text primary key, json text not null, updated_at integer not null);
create table if not exists pending_auth (id text primary key, csrf_hash text not null, client_id text not null, params text not null, expires_at integer not null);
create table if not exists auth_codes (code_hash text primary key, client_id text not null, user_id text not null, params text not null, expires_at integer not null);
create table if not exists grants (grant_id text primary key, client_id text not null, user_id text not null, created_at integer not null);
create table if not exists tokens (token_hash text primary key, kind text not null, grant_id text not null, client_id text not null, user_id text not null, params text not null, expires_at integer not null);
create table if not exists used_refresh (token_hash text primary key, grant_id text not null, used_at integer not null);
create index if not exists tokens_grant on tokens(grant_id);
create index if not exists tokens_user on tokens(user_id);
create index if not exists grants_user on grants(user_id);
`;

type Row = Record<string, unknown>;

export class Store {
  readonly db: DatabaseSync;

  constructor(
    path: string,
    private readonly box: SecretBox,
    private readonly now: () => number = Date.now,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    this.db.prepare("insert or ignore into meta (k, v) values ('schema', '1')").run();
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("begin immediate");
    try {
      const r = fn();
      this.db.exec("commit");
      return r;
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  // ---------------------------------------------------------------- clients (DCR)

  saveClient(info: OAuthClientInformationFull): void {
    this.db
      .prepare("insert into clients (client_id, info_enc, created_at) values (?, ?, ?)")
      .run(info.client_id, this.box.seal(JSON.stringify(info), `client:${info.client_id}`), this.now());
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const r = this.db.prepare("select info_enc from clients where client_id = ?").get(clientId) as Row | undefined;
    if (!r) return undefined;
    return JSON.parse(this.box.open(String(r.info_enc), `client:${clientId}`)) as OAuthClientInformationFull;
  }

  /** Delete clients registered more than `olderThanMs` ago that have no grant, token, code or pending authorization. */
  sweepClients(olderThanMs: number): number {
    return Number(
      this.db
        .prepare(
          `delete from clients where created_at <= ?
             and client_id not in (select client_id from grants)
             and client_id not in (select client_id from tokens)
             and client_id not in (select client_id from auth_codes)
             and client_id not in (select client_id from pending_auth)`,
        )
        .run(this.now() - olderThanMs).changes,
    );
  }

  countClients(): number {
    return Number((this.db.prepare("select count(*) as n from clients").get() as Row).n);
  }

  // ---------------------------------------------------------------- users, Wolt sessions, preferences

  upsertUser(userId: string): void {
    const t = this.now();
    this.db.prepare("insert into users (user_id, created_at, last_seen_at) values (?, ?, ?) on conflict(user_id) do update set last_seen_at = excluded.last_seen_at").run(userId, t, t);
  }

  /**
   * Replace an existing session only (token refresh). Returns false when the session is gone (e.g. the user
   * disconnected while the refresh was in flight), so a finished refresh can never re-create deleted data.
   */
  updateWoltSession(userId: string, s: WoltSessionRecord): boolean {
    const r = this.db.prepare("update wolt_sessions set blob_enc = ?, updated_at = ? where user_id = ?").run(this.box.seal(JSON.stringify(s), `wolt:${userId}`), this.now(), userId);
    return Number(r.changes) > 0;
  }

  /** Create or replace a session (sign-in only). */
  saveWoltSession(userId: string, s: WoltSessionRecord): void {
    this.db
      .prepare("insert into wolt_sessions (user_id, blob_enc, updated_at) values (?, ?, ?) on conflict(user_id) do update set blob_enc = excluded.blob_enc, updated_at = excluded.updated_at")
      .run(userId, this.box.seal(JSON.stringify(s), `wolt:${userId}`), this.now());
  }

  getWoltSession(userId: string): WoltSessionRecord | undefined {
    const r = this.db.prepare("select blob_enc from wolt_sessions where user_id = ?").get(userId) as Row | undefined;
    if (!r) return undefined;
    return JSON.parse(this.box.open(String(r.blob_enc), `wolt:${userId}`)) as WoltSessionRecord;
  }

  deleteWoltSession(userId: string): void {
    this.db.prepare("delete from wolt_sessions where user_id = ?").run(userId);
  }

  getPrefs(userId: string): Preferences | undefined {
    const r = this.db.prepare("select json from prefs where user_id = ?").get(userId) as Row | undefined;
    if (!r) return undefined;
    return JSON.parse(this.box.open(String(r.json), `prefs:${userId}`)) as Preferences;
  }

  /** Save preferences of an existing user; returns false (and stores nothing) when the user no longer exists. */
  savePrefs(userId: string, p: Preferences): boolean {
    const r = this.db
      .prepare(
        "insert into prefs (user_id, json, updated_at) select ?, ?, ? where exists (select 1 from users where user_id = ?) " +
          "on conflict(user_id) do update set json = excluded.json, updated_at = excluded.updated_at",
      )
      .run(userId, this.box.seal(JSON.stringify(p), `prefs:${userId}`), this.now(), userId);
    return Number(r.changes) > 0;
  }

  /** Remove everything stored for a user: tokens, grants, codes, Wolt session, preferences. */
  deleteUser(userId: string): { grants: number; tokens: number } {
    return this.tx(() => {
      const tokens = Number(this.db.prepare("delete from tokens where user_id = ?").run(userId).changes);
      const grants = Number(this.db.prepare("delete from grants where user_id = ?").run(userId).changes);
      this.db.prepare("delete from auth_codes where user_id = ?").run(userId);
      this.db.prepare("delete from wolt_sessions where user_id = ?").run(userId);
      this.db.prepare("delete from prefs where user_id = ?").run(userId);
      this.db.prepare("delete from users where user_id = ?").run(userId);
      return { grants, tokens };
    });
  }

  // ---------------------------------------------------------------- authorization requests and codes

  savePending(p: PendingAuth): void {
    const { id, csrfHash, clientId, expiresAt, ...params } = p;
    this.db.prepare("insert into pending_auth (id, csrf_hash, client_id, params, expires_at) values (?, ?, ?, ?, ?)").run(id, csrfHash, clientId, JSON.stringify(params), expiresAt);
  }

  getPending(id: string): PendingAuth | undefined {
    const r = this.db.prepare("select * from pending_auth where id = ? and expires_at > ?").get(id, this.now()) as Row | undefined;
    if (!r) return undefined;
    const params = JSON.parse(String(r.params)) as Omit<PendingAuth, "id" | "csrfHash" | "clientId" | "expiresAt">;
    return { id, csrfHash: String(r.csrf_hash), clientId: String(r.client_id), expiresAt: Number(r.expires_at), ...params };
  }

  deletePending(id: string): void {
    this.db.prepare("delete from pending_auth where id = ?").run(id);
  }

  saveCode(code: string, c: CodeRecord): void {
    const { clientId, userId, expiresAt, ...params } = c;
    this.db.prepare("insert into auth_codes (code_hash, client_id, user_id, params, expires_at) values (?, ?, ?, ?, ?)").run(sha256(code), clientId, userId, JSON.stringify(params), expiresAt);
  }

  /** Read without consuming (PKCE challenge lookup). */
  peekCode(code: string): CodeRecord | undefined {
    const r = this.db.prepare("select * from auth_codes where code_hash = ? and expires_at > ?").get(sha256(code), this.now()) as Row | undefined;
    if (!r) return undefined;
    return { clientId: String(r.client_id), userId: String(r.user_id), expiresAt: Number(r.expires_at), ...(JSON.parse(String(r.params)) as Omit<CodeRecord, "clientId" | "userId" | "expiresAt">) };
  }

  /** Single use: returns the code and deletes it atomically. */
  consumeCode(code: string): CodeRecord | undefined {
    return this.tx(() => {
      const c = this.peekCode(code);
      this.db.prepare("delete from auth_codes where code_hash = ?").run(sha256(code));
      return c;
    });
  }

  // ---------------------------------------------------------------- grants and tokens

  createGrant(grantId: string, clientId: string, userId: string): void {
    this.db.prepare("insert into grants (grant_id, client_id, user_id, created_at) values (?, ?, ?, ?)").run(grantId, clientId, userId, this.now());
  }

  saveToken(token: string, t: TokenRecord): void {
    const { kind, grantId, clientId, userId, expiresAt, ...params } = t;
    this.db
      .prepare("insert into tokens (token_hash, kind, grant_id, client_id, user_id, params, expires_at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(sha256(token), kind, grantId, clientId, userId, JSON.stringify(params), expiresAt);
  }

  getToken(token: string): TokenRecord | undefined {
    const r = this.db.prepare("select * from tokens where token_hash = ? and expires_at > ?").get(sha256(token), this.now()) as Row | undefined;
    if (!r) return undefined;
    return {
      kind: String(r.kind) as TokenRecord["kind"],
      grantId: String(r.grant_id),
      clientId: String(r.client_id),
      userId: String(r.user_id),
      expiresAt: Number(r.expires_at),
      ...(JSON.parse(String(r.params)) as Pick<TokenRecord, "scopes" | "resource">),
    };
  }

  /** Rotate: delete the presented refresh token (and the grant's access tokens), remember it as used. */
  consumeRefresh(token: string, grantId: string): boolean {
    return this.tx(() => {
      const n = Number(this.db.prepare("delete from tokens where token_hash = ? and kind = 'refresh'").run(sha256(token)).changes);
      if (n === 0) return false;
      this.db.prepare("delete from tokens where grant_id = ? and kind = 'access'").run(grantId);
      this.db.prepare("insert or replace into used_refresh (token_hash, grant_id, used_at) values (?, ?, ?)").run(sha256(token), grantId, this.now());
      return true;
    });
  }

  /** A refresh token that was already rotated away: which grant, and when. */
  usedRefresh(token: string): { grantId: string; usedAt: number } | undefined {
    const r = this.db.prepare("select grant_id, used_at from used_refresh where token_hash = ?").get(sha256(token)) as Row | undefined;
    return r ? { grantId: String(r.grant_id), usedAt: Number(r.used_at) } : undefined;
  }

  deleteToken(token: string): TokenRecord | undefined {
    const t = this.getToken(token);
    if (t) this.db.prepare("delete from tokens where token_hash = ?").run(sha256(token));
    return t;
  }

  /** Revoke a whole grant (all its tokens). Returns the user id and how many grants that user still has. */
  revokeGrant(grantId: string): { userId?: string; remaining: number } {
    return this.tx(() => {
      const g = this.db.prepare("select user_id from grants where grant_id = ?").get(grantId) as Row | undefined;
      this.db.prepare("delete from tokens where grant_id = ?").run(grantId);
      this.db.prepare("delete from grants where grant_id = ?").run(grantId);
      if (!g) return { remaining: 0 };
      const userId = String(g.user_id);
      const remaining = Number((this.db.prepare("select count(*) as n from grants where user_id = ?").get(userId) as Row).n);
      return { userId, remaining };
    });
  }

  grantsOfUser(userId: string): number {
    return Number((this.db.prepare("select count(*) as n from grants where user_id = ?").get(userId) as Row).n);
  }

  /** Housekeeping: expired requests/codes/tokens, grants with no tokens left, sessions nobody can use any more. */
  sweep(refreshTtlMs: number, clientIdleMs = 7 * 24 * 60 * 60_000): void {
    const t = this.now();
    this.tx(() => {
      this.db.prepare("delete from pending_auth where expires_at <= ?").run(t);
      this.db.prepare("delete from auth_codes where expires_at <= ?").run(t);
      this.db.prepare("delete from tokens where expires_at <= ?").run(t);
      this.db.prepare("delete from used_refresh where used_at <= ?").run(t - refreshTtlMs);
      this.db.prepare("delete from grants where created_at <= ? and grant_id not in (select grant_id from tokens)").run(t - 60_000);
      this.db.prepare("delete from wolt_sessions where updated_at <= ? and user_id not in (select user_id from grants)").run(t - 60 * 60_000);
      this.sweepClients(clientIdleMs);
    });
  }
}
