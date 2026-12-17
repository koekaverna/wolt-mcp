/**
 * Smoke test: start the built server over stdio with the official SDK client and call the anonymous
 * tools against the live Wolt API (~6 HTTP requests). No token is passed, so authenticated tools
 * must fail with a clear message without touching the network.
 *
 *   npm run smoke            (Helsinki by default; override with SMOKE_LAT / SMOKE_LON)
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const serverPath = join(here, "..", "index.js");
const lat = process.env.SMOKE_LAT ?? "60.17";
const lon = process.env.SMOKE_LON ?? "24.94";

function textOf(res: unknown): string {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? "").join("\n");
}

async function main(): Promise<void> {
  const stateDir = await mkdtemp(join(tmpdir(), "wolt-mcp-smoke-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...getDefaultEnvironment(), WOLT_LAT: lat, WOLT_LON: lon, WOLT_STATE_DIR: stateDir },
    stderr: "inherit",
  });
  const client = new Client({ name: "wolt-mcp-smoke", version: "0.0.1" });
  await client.connect(transport);
  let failures = 0;

  const call = async (name: string, args: Record<string, unknown>, expectError = false): Promise<unknown> => {
    const res = await client.callTool({ name, arguments: args });
    const text = textOf(res);
    const isError = (res as { isError?: boolean }).isError === true;
    const okish = isError === expectError;
    if (!okish) failures++;
    console.log(`\n=== ${name} ${JSON.stringify(args)} -> ${isError ? "ERROR" : "ok"}${okish ? "" : "  <-- UNEXPECTED"} (${text.length} chars)`);
    console.log(text.length > 1500 ? `${text.slice(0, 1500)} ...[truncated]` : text);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  };

  try {
    const tools = await client.listTools();
    console.log(`tools (${tools.tools.length}): ${tools.tools.map((t) => t.name).join(", ")}`);
    if (tools.tools.some((t) => t.name === "place_order")) {
      failures++;
      console.log("UNEXPECTED: a place_order tool exists");
    }

    const list = (await call("find_venues", { limit: 5, sort: "rating" })) as { venues?: Array<{ slug?: string }> } | undefined;
    const sv = (await call("find_venues", { query: "pizza", kind: "restaurant", limit: 3 })) as { venues?: Array<{ slug?: string }> } | undefined;
    const slug = sv?.venues?.[0]?.slug ?? list?.venues?.[0]?.slug;
    if (!slug) throw new Error("no venue slug found");
    await call("get_venue", { venue_slug: slug });
    const menu = (await call("get_menu", { venue_slug: slug, limit: 15 })) as Record<string, unknown> | undefined;

    // pick an item (with options if possible) from a whole small menu or from the first category
    type It = { item_id: string; options?: string };
    const groups = (menu?.menu as Array<{ items: It[] }> | undefined) ?? [];
    let pool: It[] = groups.flatMap((g) => g.items);
    const firstCat = (menu?.categories as Array<{ slug: string }> | undefined)?.[0]?.slug;
    if (!pool.length && firstCat) {
      const byCat = (await call("get_menu", { venue_slug: slug, category: firstCat, limit: 5 })) as { items?: It[] } | undefined;
      pool = byCat?.items ?? [];
    }
    const itemId = (pool.find((i) => i.options) ?? pool[0])?.item_id;
    await call("get_menu", { venue_slug: slug, query: "a", limit: 3 });
    if (itemId) await call("get_item", { venue_slug: slug, item_id: itemId });
    await call("search_products", { query: "burger", limit: 3 });

    // grocery venue with a lazily loaded ("partial") assortment, Limassol
    const LIM = { lat: 34.68, lon: 33.04 }; // Limassol city centre
    await call("find_venues", { ...LIM, kind: "grocery", limit: 3 });
    const g = "wolt-market-limassol-west1";
    const tree = (await call("get_menu", { venue_slug: g })) as { categories?: unknown[] } | undefined;
    if (!tree?.categories?.length) failures++;
    const q = (await call("get_menu", { venue_slug: g, query: "eggs", limit: 3 })) as { items?: unknown[] } | undefined;
    if (!q?.items?.length) failures++;
    const c = (await call("get_menu", { venue_slug: g, category: "Eggs", limit: 3 })) as { items?: unknown[] } | undefined;
    if (!c?.items?.length) failures++;
    const rl = (await call("resolve_list", { venue_slug: g, lines: ["eggs 12", "milk 2 l", "bananas"] })) as { summary?: { found?: number } } | undefined;
    if ((rl?.summary?.found ?? 0) < 2) failures++;

    // authenticated tools without a token: must fail cleanly, no network
    await call("get_preferences", {});
    await call("get_basket", { venue_slug: slug }, true);
    await call("auth_status", {});
    // rejected locally by the link parser (foreign host), so no request reaches Wolt
    await call("login_with_magic_link", { link: "https://example.com/me/magic_login?token=not-a-real-token" }, true);
  } finally {
    await client.close();
    await rm(stateDir, { recursive: true, force: true });
  }
  console.log(`\nsmoke test ${failures === 0 ? "PASSED" : `FAILED (${failures} unexpected results)`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
