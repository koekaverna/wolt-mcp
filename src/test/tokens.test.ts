import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WoltClient } from "../client.js";
import { loadConfig } from "../config.js";
import { WoltApiError, WoltAuthError } from "../errors.js";
import { type FetchLike, TokenStore, hashToken, normalizeRefreshToken } from "../tokens.js";

interface Call {
  url: string;
  init?: RequestInit;
}

/** Fake auth server: every refresh rotates refresh token rt-N -> rt-(N+1) and issues at-(N+1). */
function fakeWolt(opts: { expiresIn?: number; delayMs?: number; apiStatuses?: number[] } = {}) {
  const calls: Call[] = [];
  let gen = 0;
  const validRefresh = new Set<string>(["rt-0"]);
  let currentAccess = "";
  const apiStatuses = [...(opts.apiStatuses ?? [])];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith("https://authentication.wolt.com/")) {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const form = new URLSearchParams(String(init?.body));
      const rt = form.get("refresh_token") ?? "";
      if (form.get("grant_type") !== "refresh_token" || !validRefresh.has(rt)) {
        return new Response(JSON.stringify({ error_code: 126, msg: "invalid credentials" }), { status: 401 });
      }
      validRefresh.delete(rt); // rotation: the old token dies
      gen++;
      validRefresh.add(`rt-${gen}`);
      currentAccess = `at-${gen}`;
      return new Response(JSON.stringify({ access_token: currentAccess, refresh_token: `rt-${gen}`, expires_in: opts.expiresIn ?? 1800 }), { status: 200 });
    }
    // API: forced statuses first, then 200 only for the current access token
    const forced = apiStatuses.shift();
    const auth = new Headers(init?.headers).get("authorization");
    if (forced !== undefined && forced !== 200) return new Response(JSON.stringify({ message: "Invalid or expired access token" }), { status: forced });
    if (auth !== `Bearer ${currentAccess}`) return new Response(JSON.stringify({ message: "Invalid or expired access token" }), { status: 401 });
    return new Response(JSON.stringify({ ok: true, auth }), { status: 200 });
  };
  return {
    fetchImpl,
    calls,
    refreshCalls: () => calls.filter((c) => c.url.startsWith("https://authentication.wolt.com/")).length,
    apiCalls: () => calls.filter((c) => !c.url.startsWith("https://authentication.wolt.com/")).length,
    expireAccess: () => {
      currentAccess = "revoked";
    },
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wolt-mcp-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function readState(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, "tokens.json"), "utf8")) as Record<string, unknown>;
}

describe("normalizeRefreshToken", () => {
  it("accepts raw, JSON-quoted and URL-encoded cookie values", () => {
    assert.equal(normalizeRefreshToken("abc-123"), "abc-123");
    assert.equal(normalizeRefreshToken('"abc-123"'), "abc-123");
    assert.equal(normalizeRefreshToken("%22abc-123%22"), "abc-123");
    assert.equal(normalizeRefreshToken("  "), undefined);
    assert.equal(normalizeRefreshToken(undefined), undefined);
  });
});

describe("TokenStore", () => {
  it("refreshes lazily and persists the rotated refresh token, access token and expiry", async () => {
    const w = fakeWolt({ expiresIn: 1800 });
    let now = 1_000_000;
    const store = new TokenStore({ stateDir: dir, envRefreshToken: '"rt-0"', fetchImpl: w.fetchImpl, now: () => now });
    assert.equal(await store.getAccessToken(), "at-1");
    const st = await readState();
    assert.equal(st.refresh_token, "rt-1");
    assert.equal(st.access_token, "at-1");
    assert.equal(st.access_token_expires_at, 1_000_000 + 1800 * 1000);
    assert.equal(st.seed_hash, hashToken("rt-0"));
    assert.ok(!JSON.stringify(st).includes("rt-0"), "seed token itself is not stored");

    // cached while valid
    now += 10 * 60_000;
    assert.equal(await store.getAccessToken(), "at-1");
    assert.equal(w.refreshCalls(), 1);

    // within the 60 s margin before expiry -> refresh with the rotated token
    now = 1_000_000 + 1800 * 1000 - 30_000;
    assert.equal(await store.getAccessToken(), "at-2");
    assert.equal(w.refreshCalls(), 2);
    assert.equal(new URLSearchParams(String(w.calls[1]?.init?.body)).get("refresh_token"), "rt-1");
    assert.equal((await readState()).refresh_token, "rt-2");
  });

  it("prefers the state file over the env var it was seeded from (restart survives rotation)", async () => {
    const w = fakeWolt();
    const a = new TokenStore({ stateDir: dir, envRefreshToken: "rt-0", fetchImpl: w.fetchImpl });
    await a.getAccessToken(); // rt-0 -> rt-1, rt-0 is now dead
    // "restart": same env value, state file must win, and the access token is reused without refresh
    const b = new TokenStore({ stateDir: dir, envRefreshToken: "rt-0", fetchImpl: w.fetchImpl });
    assert.equal(await b.getAccessToken(), "at-1");
    assert.equal(w.refreshCalls(), 1);
  });

  it("uses a freshly pasted env token when it differs from the state file's seed", async () => {
    await writeFile(
      join(dir, "tokens.json"),
      JSON.stringify({ version: 1, refresh_token: "stale-rt", access_token: "stale-at", access_token_expires_at: 0, seed_hash: hashToken("old-seed"), updated_at: "x" }),
    );
    const w = fakeWolt();
    const store = new TokenStore({ stateDir: dir, envRefreshToken: "rt-0", fetchImpl: w.fetchImpl });
    assert.equal(await store.getAccessToken(), "at-1");
    assert.equal(new URLSearchParams(String(w.calls[0]?.init?.body)).get("refresh_token"), "rt-0");
    const st = await readState();
    assert.equal(st.seed_hash, hashToken("rt-0"));
    assert.equal(st.refresh_token, "rt-1");
  });

  it("works from the state file alone when no env var is set", async () => {
    await writeFile(join(dir, "tokens.json"), JSON.stringify({ version: 1, refresh_token: "rt-0", updated_at: "x" }));
    const w = fakeWolt();
    const store = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: w.fetchImpl });
    assert.equal(await store.getAccessToken(), "at-1");
  });

  it("single-flight: concurrent callers share one refresh", async () => {
    const w = fakeWolt({ delayMs: 30 });
    const store = new TokenStore({ stateDir: dir, envRefreshToken: "rt-0", fetchImpl: w.fetchImpl });
    const results = await Promise.all(Array.from({ length: 8 }, () => store.getAccessToken()));
    assert.deepEqual(new Set(results), new Set(["at-1"]));
    assert.equal(w.refreshCalls(), 1);
    assert.equal((await readState()).refresh_token, "rt-1");
  });

  it("throws a WoltAuthError with instructions when no token is configured", async () => {
    const w = fakeWolt();
    const store = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: w.fetchImpl });
    await assert.rejects(store.getAccessToken(), (e: unknown) => e instanceof WoltAuthError && /WOLT_REFRESH_TOKEN/.test(e.message) && /__wrtoken/.test(e.message));
    assert.equal(w.calls.length, 0);
  });

  it("reports a dead session clearly and never echoes the token", async () => {
    const w = fakeWolt();
    const store = new TokenStore({ stateDir: dir, envRefreshToken: "bogus-refresh-token-value", fetchImpl: w.fetchImpl });
    await assert.rejects(store.getAccessToken(), (e: unknown) => {
      assert.ok(e instanceof WoltAuthError);
      assert.match(e.message, /HTTP 401/);
      assert.match(e.message, /invalid credentials/);
      assert.ok(!e.message.includes("bogus-refresh-token-value"));
      return true;
    });
  });
});

describe("WoltClient 401 handling", () => {
  const cfg = loadConfig({});

  it("refreshes once and retries a request that got 401", async () => {
    const w = fakeWolt();
    const store = new TokenStore({ stateDir: dir, envRefreshToken: "rt-0", fetchImpl: w.fetchImpl });
    const client = new WoltClient(cfg, store, w.fetchImpl);
    await client.deliveryInfo(); // initial refresh -> at-1
    w.expireAccess(); // server-side revocation: at-1 now gets 401 (but has not "expired" locally)
    const res = await client.deliveryInfo();
    assert.deepEqual(res, { ok: true, auth: "Bearer at-2" });
    assert.equal(w.refreshCalls(), 2);
    assert.equal((await readState()).refresh_token, "rt-2");
  });

  it("concurrent 401s trigger a single refresh", async () => {
    const w = fakeWolt({ delayMs: 20 });
    const store = new TokenStore({ stateDir: dir, envRefreshToken: "rt-0", fetchImpl: w.fetchImpl });
    const client = new WoltClient(cfg, store, w.fetchImpl);
    await client.deliveryInfo();
    w.expireAccess();
    const results = await Promise.all([client.deliveryInfo(), client.ordersPage(), client.basketsPage(1, 2), client.userMe()]);
    for (const r of results) assert.deepEqual(r, { ok: true, auth: "Bearer at-2" });
    assert.equal(w.refreshCalls(), 2, "one initial refresh + exactly one for the 401 burst");
  });

  it("gives up after one retry and surfaces status, path and body", async () => {
    const w = fakeWolt({ apiStatuses: [200, 401, 401] });
    const store = new TokenStore({ stateDir: dir, envRefreshToken: "rt-0", fetchImpl: w.fetchImpl });
    const client = new WoltClient(cfg, store, w.fetchImpl);
    await client.deliveryInfo();
    await assert.rejects(client.deliveryInfo(), (e: unknown) => {
      assert.ok(e instanceof WoltApiError);
      assert.equal(e.status, 401);
      assert.match(e.message, /restaurant-api\.wolt\.com\/v2\/delivery\/info/);
      assert.match(e.message, /Invalid or expired access token/);
      return true;
    });
    assert.equal(w.refreshCalls(), 2);
  });

  it("anonymous calls work without any token configured and send no Authorization", async () => {
    const calls: Call[] = [];
    const f: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ sections: [] }), { status: 200 });
    };
    const store = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: f });
    const client = new WoltClient(cfg, store, f);
    await client.venueListPage(60.17, 24.94);
    assert.equal(calls.length, 1);
    assert.equal(new Headers(calls[0]?.init?.headers).get("authorization"), null);
  });
});
