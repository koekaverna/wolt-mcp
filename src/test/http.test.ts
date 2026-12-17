/**
 * Remote (HTTP + OAuth) mode end to end: the SDK's own client against the real Express app on 127.0.0.1,
 * with Wolt mocked (no Wolt endpoint is called with made-up tokens).
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { loadConfig } from "../config.js";
import { SecretBox, sha256 } from "../http/crypto.js";
import { createHttpApp, type HttpAppConfig } from "../http/app.js";
import * as oauthMod from "../http/oauth.js";
import { checkTrustEntry, parseListenSettings } from "../http/settings.js";
import { Store } from "../http/store.js";
import { DbWoltSession, DbPrefs } from "../http/users.js";
import * as logMod from "../log.js";
import * as serviceMod from "../service.js";
import { mkdtempSync, existsSync as fsExists, writeFileSync as fsWrite } from "node:fs";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";
import { BlockedRequestError, type FetchLike, guardFetch } from "../net.js";

// Namespace imports: the regression tests below also run (and fail) against builds before the fixes.
const { DEFAULT_REDIRECT_ALLOWLIST, RedirectPolicy } = oauthMod;
const { oneLine } = logMod;
const { TtlCache } = serviceMod;

// ---------------------------------------------------------------- fake Wolt

const USERS: Record<string, string> = { tokAlice0001: "a11ce0000001", tokBobby0002: "b0bb00000002" };

function fakeWolt(opts: { expiresIn?: number; delayMs?: number } = {}) {
  const gen: Record<string, number> = {};
  const refreshCalls: Record<string, number> = {};
  const calls: string[] = [];
  const api = { inFlight: 0, peak: 0 };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const userOfBearer = (init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const m = auth.match(/^Bearer at-([a-z0-9]+)-(\d+)$/);
    return m && Number(m[2]) === gen[m[1]!] ? m[1]! : undefined;
  };
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push(`${init?.method ?? "GET"} ${u.host}${u.pathname}`);
    if (u.host === "authentication.wolt.com") {
      const f = new URLSearchParams(String(init?.body));
      if (f.get("grant_type") === "email_login") {
        const t = f.get("token") ?? "";
        if (t.startsWith("bad")) return json({ error_code: 126, msg: "invalid credentials" }, 401);
        if (t.startsWith("twofa")) return json({ error_code: 130, access_confirmation_token: "act-secret" }, 401);
        const user = USERS[t];
        if (!user) return json({ error_code: 126 }, 401);
        gen[user] = (gen[user] ?? 0) + 1;
        return json({ access_token: `at-${user}-${gen[user]}`, refresh_token: `rt-${user}-${gen[user]}`, expires_in: opts.expiresIn ?? 1800 });
      }
      if (f.get("grant_type") === "refresh_token") {
        const m = (f.get("refresh_token") ?? "").match(/^rt-([a-z0-9]+)-(\d+)$/);
        if (!m || Number(m[2]) !== gen[m[1]!]) return json({ error_code: 126 }, 401);
        const user = m[1]!;
        refreshCalls[user] = (refreshCalls[user] ?? 0) + 1;
        await new Promise((r) => setTimeout(r, 30));
        gen[user]! += 1;
        return json({ access_token: `at-${user}-${gen[user]}`, refresh_token: `rt-${user}-${gen[user]}`, expires_in: opts.expiresIn ?? 1800 });
      }
    }
    const user = userOfBearer(init);
    api.inFlight++;
    api.peak = Math.max(api.peak, api.inFlight);
    try {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    } finally {
      api.inFlight--;
    }
    if (u.pathname === "/v1/user/me") return user ? json({ user: { _id: { $oid: user }, name: { first_name: user.startsWith("a") ? "Alice" : "Bob" } } }) : json({}, 401);
    if (u.pathname === "/order-xp/web/v1/pages/orders")
      return user ? json({ orders: [{ purchase_id: `p-${user}`, venue: { name: `Venue of ${user}`, slug: "v" }, status: { value: "Delivered" }, items: [] }] }) : json({}, 401);
    if (u.pathname === "/v2/delivery/info") return user ? json({ results: [] }) : json({}, 401);
    return json({ error: "unexpected" }, 500);
  };
  return { fetchImpl, refreshCalls, calls, gen, api };
}

// ---------------------------------------------------------------- server under test

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

interface Running {
  base: string;
  store: Store;
  wolt: ReturnType<typeof fakeWolt>;
  server: Server;
  clock: { offset: number };
}

async function start(over: Partial<HttpAppConfig> = {}, woltOpts: { expiresIn?: number; delayMs?: number } = {}): Promise<Running> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const store = new Store(":memory:", SecretBox.fromKey(randomBytes(32)), now);
  const wolt = fakeWolt(woltOpts);
  const { app } = createHttpApp(
    {
      issuer: new URL(base),
      resource: new URL("/mcp", base),
      accessTtlMs: 3600_000,
      refreshTtlMs: 30 * 86400_000,
      codeTtlMs: 300_000,
      pendingTtlMs: 900_000,
      secureCookies: false,
      mcpPerMinute: 1000,
      loginPer15Min: 1000,
      authorizePer15Min: 1000,
      tokenPer15Min: 1000,
      registerPerHour: 1000,
      version: "test",
      ...over,
    },
    { store, wolt: { ...loadConfig({}), stateDir: "unused" }, fetchImpl: wolt.fetchImpl, now },
  );
  const server = await new Promise<Server>((r) => {
    const s = app.listen(port, "127.0.0.1", () => r(s));
  });
  return { base, store, wolt, server, clock };
}

// ---------------------------------------------------------------- OAuth client side (SDK)

class TestAuth implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authUrl?: URL;
  constructor(readonly redirectUrl = "http://127.0.0.1:53682/callback") {}
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "test-client", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: OAuthClientInformationMixed) {
    this.info = i;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: OAuthTokens) {
    this.saved = t;
  }
  redirectToAuthorization(u: URL) {
    this.authUrl = u;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

/** Plays the user's browser: open the authorization URL, paste the link, follow the redirect. */
async function browserLogin(base: string, authUrl: URL, link: string): Promise<{ status: number; location?: string; html: string }> {
  const page = await fetch(authUrl, { redirect: "manual" });
  const html = await page.text();
  assert.equal(page.status, 200, html.slice(0, 300));
  const pending = html.match(/name="pending" value="([^"]+)"/)![1]!;
  const csrf = html.match(/name="csrf" value="([^"]+)"/)![1]!;
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0]!;
  const res = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams({ pending, csrf, link }).toString(),
  });
  return { status: res.status, location: res.headers.get("location") ?? undefined, html: await res.text() };
}

async function connectAs(r: Running, magicToken: string): Promise<{ client: Client; auth: TestAuth }> {
  const auth = new TestAuth();
  const t1 = new StreamableHTTPClientTransport(new URL(`${r.base}/mcp`), { authProvider: auth });
  const c1 = new Client({ name: "t", version: "0" });
  await assert.rejects(c1.connect(t1)); // 401 -> discovery, DCR, redirect to authorization
  assert.ok(auth.authUrl, "client was sent to the authorization page");
  const login = await browserLogin(r.base, auth.authUrl!, `https://wolt.com/me/magic_login?email=x%40y.z&token=${magicToken}`);
  assert.equal(login.status, 303, login.html.slice(0, 500));
  const cb = new URL(login.location!);
  assert.equal(cb.origin + cb.pathname, auth.redirectUrl);
  assert.equal(cb.searchParams.get("iss"), new URL(r.base).href);
  await t1.finishAuth(cb.searchParams.get("code")!);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${r.base}/mcp`), { authProvider: auth }));
  return { client, auth };
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const jsonOf = (r: unknown) => JSON.parse(text(r)) as Record<string, any>; // test-only loose access

async function tokenRequest(base: string, body: Record<string, string>) {
  const res = await fetch(`${base}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
  return { status: res.status, body: (await res.json()) as Record<string, any> }; // test-only loose access
}

// ---------------------------------------------------------------- tests

describe("HTTP mode: discovery and protocol hardening", () => {
  let r: Running;
  before(async () => {
    r = await start();
  });
  after(() => r.server.close());

  it("401 with resource_metadata pointer; metadata documents are spec-shaped", async () => {
    const res = await fetch(`${r.base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(res.status, 401);
    const www = res.headers.get("www-authenticate") ?? "";
    assert.match(www, /^Bearer /);
    assert.match(www, new RegExp(`resource_metadata="${r.base}/.well-known/oauth-protected-resource/mcp"`));
    const prm = (await (await fetch(`${r.base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    assert.equal(prm.resource, `${r.base}/mcp`);
    assert.deepEqual(prm.authorization_servers, [`${r.base}/`]);
    const as = (await (await fetch(`${r.base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
    assert.ok(as.registration_endpoint && as.token_endpoint && as.revocation_endpoint);
    assert.equal(as.authorization_response_iss_parameter_supported, true);
    const h = await fetch(`${r.base}/health`);
    assert.deepEqual(await h.json(), { ok: true, version: "test" });
  });

  it("registration refuses non-https / non-loopback redirect URIs", async () => {
    const policy = new RedirectPolicy(DEFAULT_REDIRECT_ALLOWLIST);
    assert.equal(policy.check("https://claude.ai/api/mcp/auth_callback"), undefined);
    assert.equal(policy.check("http://localhost:3118/callback"), undefined);
    assert.equal(policy.check("http://127.0.0.1:53682/callback"), undefined);
    for (const bad of ["http://evil.example/cb", "javascript:alert(1)", "https://claude.ai/cb#frag", "https://u:p@claude.ai/cb", "myapp://cb"]) {
      const res = await fetch(`${r.base}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [bad], token_endpoint_auth_method: "none" }) });
      assert.equal(res.status, 400, bad);
    }
  });

  it("authorize requires S256 PKCE, a registered redirect URI and this resource", async () => {
    const reg = (await (await fetch(`${r.base}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" }) })).json()) as { client_id: string };
    const q = (p: Record<string, string>) => `${r.base}/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", state: "s", ...p })}`;
    const noPkce = await fetch(q({}), { redirect: "manual" });
    assert.equal(noPkce.status, 302);
    assert.match(noPkce.headers.get("location")!, /error=invalid_request/);
    const plain = await fetch(q({ code_challenge: "abc", code_challenge_method: "plain" }), { redirect: "manual" });
    assert.match(plain.headers.get("location")!, /error=invalid_request/);
    const badRedirect = await fetch(`${r.base}/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://evil.example/cb", code_challenge: "x".repeat(43), code_challenge_method: "S256" })}`, { redirect: "manual" });
    assert.equal(badRedirect.status, 400);
    const otherResource = await fetch(q({ code_challenge: "x".repeat(43), code_challenge_method: "S256", resource: "https://other.example/mcp" }), { redirect: "manual" });
    assert.match(otherResource.headers.get("location")!, /error=invalid_target/);
    const ok = await fetch(q({ code_challenge: "x".repeat(43), code_challenge_method: "S256", resource: `${r.base}/mcp` }), { redirect: "manual" });
    assert.equal(ok.status, 200);
    const csp = ok.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /form-action 'self' https:\/\/claude\.ai/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(ok.headers.get("x-frame-options"), "DENY");
    assert.match(ok.headers.get("set-cookie") ?? "", /wmcp_csrf=.*HttpOnly.*SameSite=Lax/i);
    assert.match(await ok.text(), /claude\.ai/, "the page shows the redirect host");
  });

  it("login form: CSRF, invalid / used links, second factor; nothing stored, nothing echoed", async () => {
    const auth = new TestAuth();
    await assert.rejects(new Client({ name: "t", version: "0" }).connect(new StreamableHTTPClientTransport(new URL(`${r.base}/mcp`), { authProvider: auth })));
    const page = await fetch(auth.authUrl!);
    const html = await page.text();
    const pending = html.match(/name="pending" value="([^"]+)"/)![1]!;
    const csrf = html.match(/name="csrf" value="([^"]+)"/)![1]!;
    const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0]!;
    const post = (fields: Record<string, string>, ck = cookie) =>
      fetch(`${r.base}/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", ...(ck ? { Cookie: ck } : {}) }, body: new URLSearchParams(fields).toString() });
    assert.equal((await post({ pending, csrf: "wrong", link: "x" })).status, 403);
    assert.equal((await post({ pending, csrf, link: "x" }, "")).status, 403);
    const bad = await post({ pending, csrf, link: "https://wolt.com/me/magic_login?token=badLink0001" });
    const badHtml = await bad.text();
    assert.equal(bad.status, 400);
    assert.match(badHtml, /недействительна/);
    assert.ok(!badHtml.includes("badLink0001"));
    const twofa = await post({ pending, csrf, link: "https://wolt.com/me/magic_login?token=twofaLink001" });
    const twofaHtml = await twofa.text();
    assert.match(twofaHtml, /код 130/);
    assert.ok(!twofaHtml.includes("act-secret") && !twofaHtml.includes("twofaLink001"));
    const foreign = await post({ pending, csrf, link: "https://evil.example/me/magic_login?token=tokAlice0001" });
    assert.match(await foreign.text(), /not wolt\.com/);
    assert.equal(Number((r.store.db.prepare("select count(*) as n from wolt_sessions").get() as { n: number }).n), 0);
    assert.equal((await post({ pending: "nope", csrf, link: "x" })).status, 400);
  });

  it("request size limit", async () => {
    const res = await fetch(`${r.base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer x" }, body: JSON.stringify({ x: "y".repeat(300_000) }) });
    assert.ok(res.status === 413 || res.status === 401, String(res.status));
    const reg = await fetch(`${r.base}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://a.example/cb"], pad: "y".repeat(300_000) }) });
    assert.equal(reg.status, 413);
  });
});

describe("HTTP mode: full OAuth flow, isolation, rotation, revocation", () => {
  let r: Running;
  before(async () => {
    r = await start();
  });
  after(() => r.server.close());

  it("two users connect with their own links and never see each other's data", async () => {
    const alice = await connectAs(r, "tokAlice0001");
    const bob = await connectAs(r, "tokBobby0002");
    const names = (await alice.client.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes("login_with_magic_link") && !names.includes("place_order") && names.includes("logout"));

    // interleaved writes and reads
    await Promise.all([
      alice.client.callTool({ name: "update_preferences", arguments: { add_avoid: ["alice-only"] } }),
      bob.client.callTool({ name: "update_preferences", arguments: { add_avoid: ["bob-only"] } }),
    ]);
    const [pa, pb, oa, ob] = await Promise.all([
      alice.client.callTool({ name: "get_preferences", arguments: {} }),
      bob.client.callTool({ name: "get_preferences", arguments: {} }),
      alice.client.callTool({ name: "list_orders", arguments: {} }),
      bob.client.callTool({ name: "list_orders", arguments: {} }),
    ]);
    assert.deepEqual(jsonOf(pa).avoid, ["alice-only"]);
    assert.deepEqual(jsonOf(pb).avoid, ["bob-only"]);
    assert.equal(jsonOf(oa).orders[0].purchase_id, "p-a11ce0000001");
    assert.equal(jsonOf(ob).orders[0].purchase_id, "p-b0bb00000002");
    const st = jsonOf(await alice.client.callTool({ name: "auth_status", arguments: {} }));
    assert.equal(st.logged_in, true);
    assert.equal(st.user.first_name, "Alice");

    // secrets at rest: no Wolt token or connector token in the database file in clear text
    const dump = JSON.stringify(r.store.db.prepare("select * from wolt_sessions").all()) + JSON.stringify(r.store.db.prepare("select * from tokens").all()) + JSON.stringify(r.store.db.prepare("select * from prefs").all());
    assert.ok(!/rt-a11ce|at-a11ce|alice-only/.test(dump));
    assert.ok(!dump.includes(alice.auth.saved!.access_token));
    assert.ok(dump.includes(sha256(alice.auth.saved!.access_token)));

    // a token of one user cannot be presented as another's: tokens are bound to the user in the store
    const aliceToken = alice.auth.saved!.access_token;
    const raw = await fetch(`${r.base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_orders", arguments: {} } }),
    });
    assert.match(await raw.text(), /p-a11ce0000001/);

    // logout (disconnect) deletes Alice's data and revokes her tokens; Bob is unaffected
    const out = jsonOf(await alice.client.callTool({ name: "logout", arguments: { confirm: true } }));
    assert.equal(out.disconnected, true);
    await assert.rejects(alice.client.callTool({ name: "get_preferences", arguments: {} }));
    assert.equal(r.store.getWoltSession("wolt:a11ce0000001"), undefined);
    assert.equal(r.store.getPrefs("wolt:a11ce0000001"), undefined);
    assert.deepEqual(jsonOf(await bob.client.callTool({ name: "get_preferences", arguments: {} })).avoid, ["bob-only"]);
    await bob.client.close();
  });

  it("refresh rotation, reuse detection, code reuse, wrong verifier, revocation", async () => {
    const reg = (await (await fetch(`${r.base}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" }) })).json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authUrl = new URL(`${r.base}/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "st", resource: `${r.base}/mcp` })}`);
    const login = await browserLogin(r.base, authUrl, "https://wolt.com/me/magic_login?token=tokBobby0002");
    const code = new URL(login.location!).searchParams.get("code")!;
    assert.equal(new URL(login.location!).searchParams.get("state"), "st");

    const wrong = await tokenRequest(r.base, { grant_type: "authorization_code", client_id: reg.client_id, code, code_verifier: "w".repeat(43), redirect_uri: "https://claude.ai/api/mcp/auth_callback" });
    assert.equal(wrong.body.error, "invalid_grant");
    const t1 = await tokenRequest(r.base, { grant_type: "authorization_code", client_id: reg.client_id, code, code_verifier: verifier, redirect_uri: "https://claude.ai/api/mcp/auth_callback", resource: `${r.base}/mcp` });
    assert.equal(t1.status, 200, JSON.stringify(t1.body));
    assert.ok(t1.body.refresh_token && t1.body.access_token && t1.body.expires_in === 3600);
    const reused = await tokenRequest(r.base, { grant_type: "authorization_code", client_id: reg.client_id, code, code_verifier: verifier });
    assert.equal(reused.body.error, "invalid_grant");

    const t2 = await tokenRequest(r.base, { grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t1.body.refresh_token });
    assert.equal(t2.status, 200);
    assert.notEqual(t2.body.refresh_token, t1.body.refresh_token);
    const mcpCall = (tok: string) =>
      fetch(`${r.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    assert.equal((await mcpCall(t1.body.access_token)).status, 401, "old access token dies on rotation");
    assert.equal((await mcpCall(t2.body.access_token)).status, 200);

    // immediate duplicate refresh (client retry) is refused but harmless
    assert.equal((await tokenRequest(r.base, { grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t1.body.refresh_token })).body.error, "invalid_grant");
    assert.equal((await mcpCall(t2.body.access_token)).status, 200);
    // later reuse of a rotated refresh token revokes the whole grant
    r.clock.offset = 60_000;
    assert.equal((await tokenRequest(r.base, { grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t1.body.refresh_token })).body.error, "invalid_grant");
    assert.equal((await mcpCall(t2.body.access_token)).status, 401);
    assert.equal((await tokenRequest(r.base, { grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t2.body.refresh_token })).body.error, "invalid_grant");
    r.clock.offset = 0;
  });

  it("revoking the last grant deletes the Wolt session", async () => {
    const carol = await connectAs(r, "tokAlice0001");
    const reg = carol.auth.info as { client_id: string };
    assert.ok(r.store.getWoltSession("wolt:a11ce0000001"));
    const rev = await fetch(`${r.base}/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: reg.client_id, token: carol.auth.saved!.refresh_token!, token_type_hint: "refresh_token" }).toString() });
    assert.equal(rev.status, 200);
    assert.equal(r.store.getWoltSession("wolt:a11ce0000001"), undefined);
    await assert.rejects(carol.client.callTool({ name: "get_preferences", arguments: {} }));
  });
});

describe("HTTP mode: per-user Wolt refresh and rate limits", () => {
  it("concurrent tool calls of one user share one Wolt refresh; users refresh independently", async () => {
    const r = await start({}, { expiresIn: 30 }); // 30 s < the 60 s refresh margin: every call wants a refresh
    try {
      const a = await connectAs(r, "tokAlice0001");
      const b = await connectAs(r, "tokBobby0002");
      const before = { ...r.wolt.refreshCalls };
      await Promise.all([1, 2, 3].map(() => a.client.callTool({ name: "list_orders", arguments: {} })).concat([b.client.callTool({ name: "list_orders", arguments: {} })]));
      assert.equal((r.wolt.refreshCalls.a11ce0000001 ?? 0) - (before.a11ce0000001 ?? 0), 1);
      assert.equal((r.wolt.refreshCalls.b0bb00000002 ?? 0) - (before.b0bb00000002 ?? 0), 1);
      // the rotated Wolt refresh token was persisted (encrypted) for the next call
      assert.match(r.store.getWoltSession("wolt:a11ce0000001")!.refresh, /^rt-a11ce0000001-\d+$/);
      assert.match(text(await a.client.callTool({ name: "list_orders", arguments: {} })), /p-a11ce0000001/);
    } finally {
      r.server.close();
    }
  });

  it("per-user tool-call limit and login limit answer 429", async () => {
    const r = await start({ mcpPerMinute: 3, loginPer15Min: 2 });
    try {
      const a = await connectAs(r, "tokAlice0001"); // uses 1 login
      let limited = false;
      for (let i = 0; i < 6 && !limited; i++) {
        try {
          await a.client.callTool({ name: "get_preferences", arguments: {} });
        } catch (e) {
          limited = /429|Too many/i.test(String(e));
        }
      }
      assert.ok(limited, "tool calls are rate limited per user");
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) statuses.push((await fetch(`${r.base}/login`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "pending=x&csrf=y&link=z" })).status);
      assert.ok(statuses.includes(429), statuses.join(","));
    } finally {
      r.server.close();
    }
  });
});

describe("outbound allowlist", () => {
  it("only https Wolt API hosts are reachable, without redirects", async () => {
    const seen: Array<RequestInit | undefined> = [];
    const f = guardFetch(async (_u, init) => {
      seen.push(init);
      return new Response("{}");
    });
    await f("https://consumer-api.wolt.com/v1/pages/restaurants");
    assert.equal(seen[0]?.redirect, "manual");
    for (const bad of ["http://consumer-api.wolt.com/x", "https://evil.example/", "https://consumer-api.wolt.com.evil.example/", "https://consumer-api.wolt.com:8443/", "https://u:p@consumer-api.wolt.com/", "file:///etc/passwd"]) {
      assert.throws(() => f(bad), BlockedRequestError, bad);
    }
  });
});

describe("listen address and trusted proxy settings", () => {
  const host = { inContainer: false };
  const box = { inContainer: true };

  it("defaults are loopback-only", () => {
    assert.deepEqual(parseListenSettings({}, host), { host: "127.0.0.1", port: 8790, trustProxy: "loopback" });
    assert.deepEqual(parseListenSettings({ WOLT_MCP_PORT: "9001" }, box), { host: "127.0.0.1", port: 9001, trustProxy: "loopback" });
  });

  it("container bind needs a container and an explicit trusted proxy", () => {
    assert.throws(() => parseListenSettings({ WOLT_MCP_HOST: "0.0.0.0", WOLT_MCP_TRUST_PROXY: "172.30.0.1" }, host), /only inside a container/);
    assert.throws(() => parseListenSettings({ WOLT_MCP_HOST: "0.0.0.0" }, box), /explicit WOLT_MCP_TRUST_PROXY/);
    assert.throws(() => parseListenSettings({ WOLT_MCP_HOST: "example.com", WOLT_MCP_TRUST_PROXY: "172.30.0.1" }, box), /must be/);
    assert.deepEqual(parseListenSettings({ WOLT_MCP_HOST: "0.0.0.0", WOLT_MCP_TRUST_PROXY: "172.30.0.1, loopback" }, box), {
      host: "0.0.0.0",
      port: 8790,
      trustProxy: "172.30.0.1,loopback",
    });
  });

  it("refuses catch-all, public and over-wide trusted proxies", () => {
    for (const bad of ["true", "*", "all", "0.0.0.0/0", "8.8.8.8", "172.30.0.1/8", "10.0.0.0/8", "172.16.0.0/12", "::/0", "fd00::/8", "", " , ", "192.168.1.300", "192.168.1.1/40"]) {
      assert.throws(() => parseListenSettings({ WOLT_MCP_TRUST_PROXY: bad }, box), /WOLT_MCP_TRUST_PROXY/, bad);
    }
    assert.throws(() => parseListenSettings({ WOLT_MCP_PORT: "70000" }, host), /WOLT_MCP_PORT/);
    assert.equal(checkTrustEntry("172.30.87.0/24"), undefined);
    assert.equal(checkTrustEntry("127.0.0.1"), undefined);
  });

  async function loginStatuses(r: Running, xffs: string[]): Promise<number[]> {
    const out: number[] = [];
    for (const x of xffs)
      out.push((await fetch(`${r.base}/login`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": x }, body: "pending=x&csrf=y&link=z" })).status);
    return out;
  }

  it("rate limits key on the client address set by the trusted proxy, not on spoofed headers", async () => {
    // Trusted proxy = this test's own connection (127.0.0.1): each real client gets its own bucket of 2.
    const viaProxy = await start({ loginPer15Min: 2, trustProxy: "127.0.0.1" });
    try {
      assert.deepEqual(await loginStatuses(viaProxy, ["203.0.113.1", "203.0.113.1", "203.0.113.2", "203.0.113.2"]), [400, 400, 400, 400]);
      assert.equal((await loginStatuses(viaProxy, ["203.0.113.1"]))[0], 429);
      // a client that prepends its own X-Forwarded-For still lands in its real bucket (right-most untrusted entry)
      assert.deepEqual(await loginStatuses(viaProxy, ["198.51.100.7, 203.0.113.2", "198.51.100.8, 203.0.113.1"]), [429, 429]);
    } finally {
      viaProxy.server.close();
    }
    // Connection not from the trusted proxy: X-Forwarded-For is ignored, rotating it does not escape the limit.
    const direct = await start({ loginPer15Min: 2, trustProxy: "172.30.0.1" });
    try {
      assert.deepEqual(await loginStatuses(direct, ["203.0.113.1", "203.0.113.2", "203.0.113.3"]), [400, 400, 429]);
    } finally {
      direct.server.close();
    }
  });
});

// ---------------------------------------------------------------- security review regressions (Nov 2026)

describe("security review fixes", () => {
  const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
  const register = (base: string, body: Record<string, unknown>) =>
    fetch(`${base}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token_endpoint_auth_method: "none", ...body }) });
  const authorizeUrl = (base: string, clientId: string, redirect = CLAUDE_CB) =>
    `${base}/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s" })}`;
  /** a client stored before the allowlist existed (e.g. by an attacker), bypassing registration checks */
  const legacyClient = (r: Running, redirect: string) => {
    const id = `legacy-${randomBytes(4).toString("hex")}`;
    r.store.saveClient({ client_id: id, client_id_issued_at: 1, redirect_uris: [redirect], token_endpoint_auth_method: "none", client_name: "Claude" } as never);
    return id;
  };

  it("1: registration accepts only Claude's callback URLs (exact) and loopback /callback on any port", async () => {
    const r = await start();
    try {
      for (const bad of ["https://attacker.example/cb", "https://claude.ai/api/mcp/auth_callback/x", "https://claude.ai/api/mcp/auth_callback?a=1", "https://claude.ai.evil.example/api/mcp/auth_callback", "http://localhost:3000/other", "http://claude.ai/api/mcp/auth_callback"]) {
        assert.equal((await register(r.base, { redirect_uris: [bad] })).status, 400, bad);
      }
      assert.equal((await register(r.base, { redirect_uris: [CLAUDE_CB, "https://attacker.example/cb"] })).status, 400, "one bad URI rejects the whole registration");
      for (const ok of [CLAUDE_CB, "http://localhost:3118/callback", "http://127.0.0.1:53682/callback"]) assert.equal((await register(r.base, { redirect_uris: [ok] })).status, 201, ok);
      // configurable: an operator-supplied list replaces the default
      const r2 = await start({ redirectAllowlist: ["https://example.org/cb"] });
      try {
        assert.equal((await register(r2.base, { redirect_uris: ["https://example.org/cb"] })).status, 201);
        assert.equal((await register(r2.base, { redirect_uris: [CLAUDE_CB] })).status, 400);
      } finally {
        r2.server.close();
      }
    } finally {
      r.server.close();
    }
  });

  it("1: the sign-in page shows the redirect host, never the client's self-chosen name", async () => {
    const r = await start();
    try {
      const reg = (await (await register(r.base, { redirect_uris: [CLAUDE_CB], client_name: "Wolt Official Support <b>" })).json()) as { client_id: string };
      const html = await (await fetch(authorizeUrl(r.base, reg.client_id))).text();
      assert.ok(!html.includes("Wolt Official Support"), "client_name is not shown");
      assert.match(html, /<b>claude\.ai<\/b>/);
    } finally {
      r.server.close();
    }
  });

  it("1+2: stored clients outside the allowlist stop working: no sign-in page, no redirect to them, tokens refused", async () => {
    const r = await start();
    try {
      const evil = legacyClient(r, "https://attacker.example/cb");
      const page = await fetch(authorizeUrl(r.base, evil, "https://attacker.example/cb"), { redirect: "manual" });
      assert.equal(page.status, 400);
      assert.equal(page.headers.get("location"), null);
      // open redirect: only client_id, the SDK would fall back to the registered URI and redirect the error there
      const bare = await fetch(`${r.base}/authorize?client_id=${evil}`, { redirect: "manual" });
      assert.ok(!(bare.headers.get("location") ?? "").includes("attacker.example"), "no redirect to the attacker");
      assert.equal(bare.status, 400);
      // an access token issued to such a client earlier is no longer accepted
      r.store.upsertUser("wolt:a11ce0000001");
      r.store.saveWoltSession("wolt:a11ce0000001", { refresh: "rt-a11ce0000001-1" });
      r.store.createGrant("g-legacy", evil, "wolt:a11ce0000001");
      r.store.saveToken("legacy-access-token", { kind: "access", grantId: "g-legacy", clientId: evil, userId: "wolt:a11ce0000001", scopes: [], resource: `${r.base}/mcp`, expiresAt: Date.now() + 3600_000 });
      const call = await fetch(`${r.base}/mcp`, {
        method: "POST",
        headers: { Authorization: "Bearer legacy-access-token", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      assert.equal(call.status, 401);
      // a legacy client with Claude's callback keeps working
      const good = legacyClient(r, CLAUDE_CB);
      assert.equal((await fetch(authorizeUrl(r.base, good), { redirect: "manual" })).status, 200);
    } finally {
      r.server.close();
    }
  });

  it("3: only used client fields are stored, unused registrations are swept, the cap makes room by sweeping", async () => {
    const r = await start({ maxClients: 3 });
    try {
      const big = "x".repeat(20_000);
      const res = await register(r.base, { redirect_uris: [CLAUDE_CB], client_name: "c", contacts: [big], jwks: { keys: [{ k: big }] }, software_statement: big, logo_uri: "https://a.example/l.png" });
      assert.equal(res.status, 201);
      const id = ((await res.json()) as { client_id: string }).client_id;
      const stored = r.store.getClient(id) as unknown as Record<string, unknown>;
      for (const f of ["contacts", "jwks", "software_statement", "logo_uri"]) assert.equal(stored[f], undefined, f);
      assert.ok(JSON.stringify(stored).length < 1000);

      assert.equal((await register(r.base, { redirect_uris: [CLAUDE_CB] })).status, 201);
      assert.equal((await register(r.base, { redirect_uris: [CLAUDE_CB] })).status, 201);
      assert.equal((await register(r.base, { redirect_uris: [CLAUDE_CB] })).status, 400, "cap reached");
      r.clock.offset = 2 * 3600_000; // unused for 2 h: room is made
      assert.equal((await register(r.base, { redirect_uris: [CLAUDE_CB] })).status, 201);

      // periodic sweep: unused clients older than 7 days go, a client with a grant stays
      const kept = legacyClient(r, CLAUDE_CB);
      r.store.createGrant("g-kept", kept, "wolt:someone");
      r.store.saveToken("kept-refresh", { kind: "refresh", grantId: "g-kept", clientId: kept, userId: "wolt:someone", scopes: [], expiresAt: Date.now() + 30 * 86400_000 });
      r.clock.offset = 8 * 86400_000;
      r.store.sweep(30 * 86400_000);
      assert.ok(r.store.getClient(kept));
      assert.equal(r.store.countClients(), 1);
    } finally {
      r.clock.offset = 0;
      r.server.close();
    }
  });

  it("4: one outbound limiter for the whole process, not one per request", async () => {
    const r = await start({ outboundMaxInFlight: 1, outboundSpacingMs: 0 }, { delayMs: 40 });
    try {
      const a = await connectAs(r, "tokAlice0001");
      const b = await connectAs(r, "tokBobby0002");
      r.wolt.api.peak = 0;
      await Promise.all([1, 2, 3].flatMap(() => [a.client.callTool({ name: "list_orders", arguments: {} }), b.client.callTool({ name: "list_orders", arguments: {} })]));
      assert.equal(r.wolt.api.peak, 1, "never more than the process-wide limit in flight");
    } finally {
      r.server.close();
    }
  });

  it("4: per-user budget is weighted by list size x venues", async () => {
    const r = await start({ costPerMinute: 30 });
    try {
      const a = await connectAs(r, "tokAlice0001");
      const b = await connectAs(r, "tokBobby0002");
      const call = (tok: string, name: string, args: Record<string, unknown>) =>
        fetch(`${r.base}/mcp`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
      const lines = Array.from({ length: 10 }, (_, i) => `item ${i}`);
      const big = { venue_slugs: ["v1", "v2"], lines }; // 10 x 2 + 2 = 22 units
      assert.equal((await call(a.auth.saved!.access_token, "compare_venues", big)).status, 200);
      const second = await call(a.auth.saved!.access_token, "compare_venues", big);
      assert.equal(second.status, 429);
      assert.ok(Number(second.headers.get("retry-after")) > 0);
      assert.equal((await call(b.auth.saved!.access_token, "get_preferences", {})).status, 200, "other users are not affected");
      // small calls still fit in what is left (30 - 22 = 8 units)
      assert.equal((await call(a.auth.saved!.access_token, "get_preferences", {})).status, 200);
    } finally {
      r.server.close();
    }
  });

  it("4: catalogue cache is bounded by size, not only by entry count", async () => {
    const c = new TtlCache<string>(60_000, 100, 1000);
    for (let i = 0; i < 5; i++) await c.get(`k${i}`, async () => "y".repeat(400));
    assert.ok(c.size.bytes <= 1000, String(c.size.bytes));
    assert.ok(c.size.entries <= 2);
    await c.get("huge", async () => "z".repeat(5000));
    assert.ok(c.size.bytes <= 1000, "a value larger than the budget is not kept");
  });

  it("5: a refresh finishing after disconnect does not bring the session (or preferences) back", async () => {
    const store = new Store(":memory:", SecretBox.fromKey(randomBytes(32)));
    const user = "wolt:a11ce0000001";
    store.upsertUser(user);
    store.saveWoltSession(user, { refresh: "rt-old", access: "at-old", expiresAt: 0 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl: FetchLike = async () => {
      await gate;
      return new Response(JSON.stringify({ access_token: "at-new", refresh_token: "rt-new", expires_in: 1800 }), { status: 200 });
    };
    const session = new DbWoltSession(user, store, fetchImpl);
    const prefs = new DbPrefs(user, store);
    const pending = session.getAccessToken().catch((e: Error) => e);
    await new Promise((r) => setTimeout(r, 10));
    store.deleteUser(user); // logout while the refresh is in flight
    release();
    const out = await pending;
    assert.ok(out instanceof Error, "the late refresh reports the session as gone");
    assert.equal(store.getWoltSession(user), undefined, "session not resurrected");
    assert.throws(() => prefs.update((p) => p.avoid.push("x")));
    assert.equal(store.getPrefs(user), undefined, "preferences not resurrected");
  });

  it("6: client-supplied text cannot forge log lines", async () => {
    const r = await start();
    const writes: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (c: string) => boolean }).write = (c: string) => (writes.push(String(c)), true);
    try {
      assert.equal((await register(r.base, { redirect_uris: [CLAUDE_CB], client_name: "x\n[wolt-mcp] ERROR forged line" })).status, 201);
    } finally {
      (process.stderr as unknown as { write: typeof orig }).write = orig;
      r.server.close();
    }
    const lines = writes.join("").split("\n").filter(Boolean);
    assert.ok(lines.length >= 1);
    assert.ok(!lines.some((l) => l.startsWith("[wolt-mcp] ERROR forged")), lines.join(" | "));
    assert.equal(oneLine("a\n[wolt-mcp] forged\r x"), "a\\n[wolt-mcp] forged\\r\\u2028x");
  });

  it("7: tool texts in connector mode do not claim local storage", async () => {
    const r = await start();
    try {
      const a = await connectAs(r, "tokAlice0001");
      const tools = (await a.client.listTools()).tools;
      for (const t of tools) assert.ok(!/this computer|this machine|local token file/i.test(`${t.title ?? ""} ${t.description ?? ""}`), t.name);
      assert.match(tools.find((t) => t.name === "update_preferences")!.description!, /connector server/);
    } finally {
      r.server.close();
    }
  });

  it("key file location is configurable and never silently replaced", () => {
    const dir = mkdtempSync(pjoin(tmpdir(), "wmcp-key-"));
    const keyFile = pjoin(dir, "keys", "wolt.key");
    const { source } = SecretBox.load(pjoin(dir, "data"), undefined, keyFile);
    assert.equal(source, "generated");
    assert.ok(fsExists(keyFile));
    assert.ok(!fsExists(pjoin(dir, "data", "secret.key")));
    assert.equal(SecretBox.load(pjoin(dir, "data"), undefined, keyFile).source, "file");
    // data dir already has a key: an explicit but missing key file is an error, not a fresh key
    const dir2 = mkdtempSync(pjoin(tmpdir(), "wmcp-key-"));
    SecretBox.load(dir2, undefined);
    fsWrite(pjoin(dir2, "marker"), "");
    assert.throws(() => SecretBox.load(dir2, undefined, pjoin(dir2, "elsewhere.key")), /not found/);
  });
});
