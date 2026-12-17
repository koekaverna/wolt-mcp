import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WoltClient } from "../client.js";
import { loadConfig } from "../config.js";
import { MagicLinkParseError, parseMagicLink } from "../magiclink.js";
import { WoltService } from "../service.js";
import { type FetchLike, MagicLinkError, TokenStore, hashToken } from "../tokens.js";
import { registerTools } from "../tools.js";

const TOKEN = "mlt_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const LINK = `https://wolt.com/me/magic_login?email=user%40example.com&email_hash=abc123&token=${TOKEN}&attribution=x%3Ay&ref=%2Fen%2Fdiscovery`;

describe("parseMagicLink", () => {
  it("extracts token from the emailed link (with or without scheme / lang prefix)", () => {
    assert.equal(parseMagicLink(LINK).token, TOKEN);
    assert.equal(parseMagicLink(`  <${LINK}>  `).token, TOKEN);
    assert.equal(parseMagicLink(LINK.replace("https://", "")).token, TOKEN);
    assert.equal(parseMagicLink(LINK.replace("wolt.com/", "www.wolt.com/en/")).token, TOKEN);
  });

  it("decodes the token as the URL parser does", () => {
    assert.equal(parseMagicLink("https://wolt.com/me/magic_login?token=a%2Bb%2Fc%3D12345").token, "a+b/c=12345");
  });

  it("unwraps Outlook safe links", () => {
    const wrapped = `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(LINK)}&data=xyz`;
    assert.equal(parseMagicLink(wrapped).token, TOKEN);
  });

  it("accepts a bare token", () => {
    assert.equal(parseMagicLink(TOKEN).token, TOKEN);
  });

  const rejects = (input: string, re: RegExp) =>
    assert.throws(() => parseMagicLink(input), (e: unknown) => e instanceof MagicLinkParseError && re.test(e.message) && !e.message.includes(TOKEN));

  it("rejects foreign hosts, non-login paths, missing token, new_user links and junk", () => {
    rejects(LINK.replace("wolt.com", "wolt.com.evil.example"), /not wolt\.com/);
    rejects(LINK.replace("wolt.com", "evilwolt.com"), /not wolt\.com/);
    rejects(`https://wolt.com/en/discovery?token=${TOKEN}`, /not a login link/);
    rejects("https://wolt.com/me/magic_login?email=a%40b.c", /no token/);
    rejects(`${LINK}&new_user=true`, /NEW Wolt account/);
    rejects("hello there, here is my link", /neither/);
    rejects("   ", /Empty/);
  });
});

interface Call {
  url: string;
  init?: RequestInit;
}

function authServer(reply: () => Response) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith("https://authentication.wolt.com/")) {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("grant_type") === "refresh_token") {
        return new Response(JSON.stringify({ access_token: "at-refreshed", refresh_token: "rt-refreshed", expires_in: 1800 }), { status: 200 });
      }
      return reply();
    }
    if (url.includes("/v1/user/me")) return new Response(JSON.stringify({ user: { name: { first_name: "Anna" }, country: "FIN" } }), { status: 200 });
    return new Response("{}", { status: 500 });
  };
  return { fetchImpl, calls };
}

const ok = () => new Response(JSON.stringify({ access_token: "at-login", refresh_token: "rt-login", expires_in: 1800 }), { status: 200 });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wolt-mcp-login-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("magic-link exchange", () => {
  it("sends exactly the documented form and headers, no cookies", async () => {
    const s = authServer(ok);
    const store = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: s.fetchImpl, language: "fi", clientVersion: "1.16.158" });
    await store.loginWithMagicToken(TOKEN);
    assert.equal(s.calls.length, 1);
    const c = s.calls[0]!;
    assert.equal(c.url, "https://authentication.wolt.com/v1/wauth2/access_token");
    assert.equal(c.init?.method, "POST");
    assert.equal(String(c.init?.body), `grant_type=email_login&audience=wolt-com&token=${TOKEN}&capabilities=access_confirmation`);
    const h = new Headers(c.init?.headers);
    assert.equal(h.get("content-type"), "application/x-www-form-urlencoded");
    assert.equal(h.get("platform"), "Web");
    assert.equal(h.get("app-language"), "fi");
    assert.equal(h.get("client-version"), "1.16.158");
    assert.equal(h.get("clientversionnumber"), "1.16.158");
    assert.equal(h.get("cookie"), null);
    assert.equal(h.get("authorization"), null);
  });

  it("stores the session like a refresh result; it survives restart and beats a stale WOLT_REFRESH_TOKEN", async () => {
    const s = authServer(ok);
    let now = 1_000_000;
    const store = new TokenStore({ stateDir: dir, envRefreshToken: "stale-env-token", fetchImpl: s.fetchImpl, now: () => now });
    await store.loginWithMagicToken(TOKEN);
    const st = JSON.parse(await readFile(join(dir, "tokens.json"), "utf8")) as Record<string, unknown>;
    assert.equal(st.refresh_token, "rt-login");
    assert.equal(st.access_token, "at-login");
    assert.equal(st.access_token_expires_at, 1_000_000 + 1_800_000);
    assert.equal(st.origin, "magic_link");
    assert.equal(st.seed_hash, hashToken("stale-env-token"));
    assert.ok(!JSON.stringify(st).includes(TOKEN), "magic token is not stored");
    assert.equal(await store.getAccessToken(), "at-login");

    // restart with the same stale env value: stored login wins
    const again = new TokenStore({ stateDir: dir, envRefreshToken: "stale-env-token", fetchImpl: s.fetchImpl, now: () => now });
    assert.equal(await again.getAccessToken(), "at-login");
    // and refresh/rotation keep working on the login session
    now += 1_800_000;
    assert.equal(await again.getAccessToken(), "at-refreshed");
    const refreshForm = new URLSearchParams(String(s.calls.at(-1)?.init?.body));
    assert.equal(refreshForm.get("refresh_token"), "rt-login");
    assert.equal((JSON.parse(await readFile(join(dir, "tokens.json"), "utf8")) as Record<string, unknown>).refresh_token, "rt-refreshed");

    // a different env value pasted later still takes over
    const fresh = new TokenStore({ stateDir: dir, envRefreshToken: "fresh-env-token", fetchImpl: s.fetchImpl, now: () => now });
    assert.equal((await fresh.describe()).source, "WOLT_REFRESH_TOKEN (not yet refreshed)");
  });

  it("replaces an existing session", async () => {
    await writeFile(join(dir, "tokens.json"), JSON.stringify({ version: 1, refresh_token: "old-rt", access_token: "old-at", access_token_expires_at: 9e15, updated_at: "x" }));
    const s = authServer(ok);
    const store = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: s.fetchImpl });
    assert.equal(await store.getAccessToken(), "old-at");
    await store.loginWithMagicToken(TOKEN);
    assert.equal(await store.getAccessToken(), "at-login");
  });

  const cases: Array<[string, () => Response, string]> = [
    ["401 error_code 126", () => new Response(JSON.stringify({ error_code: 126, msg: "invalid credentials" }), { status: 401 }), "invalid_or_used"],
    ["404", () => new Response(JSON.stringify({ error_code: 404 }), { status: 404 }), "invalid_or_used"],
    ["400 with error_code 126", () => new Response(JSON.stringify({ error_code: 126 }), { status: 400 }), "invalid_or_used"],
    [
      "error_code 130",
      () => new Response(JSON.stringify({ error_code: 130, access_confirmation_token: "act-secret", access_confirmation_context: { user_first_name: "A" } }), { status: 401 }),
      "second_factor_required",
    ],
    ["429", () => new Response("Too many requests", { status: 429 }), "rate_limited"],
    ["500", () => new Response(`{"error_code":1,"echo":"${TOKEN}"}`, { status: 500 }), "service_error"],
  ];
  for (const [name, reply, kind] of cases) {
    it(`maps ${name} -> ${kind}, stores nothing, never echoes secrets`, async () => {
      const s = authServer(reply);
      const store = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: s.fetchImpl });
      await assert.rejects(store.loginWithMagicToken(TOKEN), (e: unknown) => {
        assert.ok(e instanceof MagicLinkError);
        assert.equal(e.kind, kind);
        assert.ok(!e.message.includes(TOKEN));
        assert.ok(!e.message.includes("act-secret"));
        if (kind === "invalid_or_used") assert.match(e.message, /WITHOUT opening it/);
        return true;
      });
      await assert.rejects(access(join(dir, "tokens.json")));
      assert.equal(await store.isConfigured(), false);
    });
  }

  it("logout deletes only the local state file", async () => {
    const s = authServer(ok);
    const store = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: s.fetchImpl });
    await store.loginWithMagicToken(TOKEN);
    const before = s.calls.length;
    assert.deepEqual(await store.logout(), { deleted_state_file: true, env_token_set: false });
    assert.equal(s.calls.length, before, "no server call");
    await assert.rejects(access(join(dir, "tokens.json")));
    assert.equal(await store.isConfigured(), false);
    assert.deepEqual(await store.logout(), { deleted_state_file: false, env_token_set: false });
  });
});

describe("login tools over MCP", () => {
  async function connect(reply: () => Response) {
    const s = authServer(reply);
    const cfg = { ...loadConfig({}), stateDir: dir };
    const tokens = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: s.fetchImpl });
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, new WoltService(new WoltClient(cfg, tokens, s.fetchImpl), cfg), tokens);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { client, call, s };
  }

  it("auth_status explains the login steps when logged out; login returns only an account summary", async () => {
    const { client, call } = await connect(ok);
    const st = await call("auth_status", {});
    const sj = JSON.parse(st.content[0]!.text) as { logged_in: boolean; login_instructions: string[] };
    assert.equal(sj.logged_in, false);
    assert.match(sj.login_instructions.join(" "), /Copy link address/);
    assert.match(sj.login_instructions.join(" "), /login_with_magic_link/);

    const r = await call("login_with_magic_link", { link: LINK });
    assert.ok(!r.isError);
    assert.deepEqual(JSON.parse(r.content[0]!.text), { logged_in: true, user: { first_name: "Anna", country: "FIN" } });
    assert.ok(!r.content[0]!.text.includes(TOKEN));

    const lo = await call("logout", {});
    assert.equal(JSON.parse(lo.content[0]!.text).logged_out, true);
    const st2 = JSON.parse((await call("auth_status", {})).content[0]!.text) as { logged_in: boolean };
    assert.equal(st2.logged_in, false);
    await client.close();
  });

  it("login errors are reported without the link or token", async () => {
    const { client, call } = await connect(() => new Response(JSON.stringify({ error_code: 126 }), { status: 401 }));
    const r = await call("login_with_magic_link", { link: LINK });
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /invalid_or_used/);
    assert.ok(!r.content[0]!.text.includes(TOKEN));
    const bad = await call("login_with_magic_link", { link: `${LINK}&new_user=true` });
    assert.equal(bad.isError, true);
    assert.ok(!bad.content[0]!.text.includes(TOKEN));
    await client.close();
  });
});
