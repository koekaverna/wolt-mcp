/** Partial (lazily loaded) grocery assortments, unit prices, venue status: fixtures are trimmed real responses. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WoltClient } from "../client.js";
import { loadConfig } from "../config.js";
import { mergeItems, parseMenu, priceFields, unitPriceFromText, venueSummary, venuesFromPage } from "../format.js";
import { WoltService } from "../service.js";
import { type FetchLike, TokenStore } from "../tokens.js";
import { registerTools } from "../tools.js";
import { deliveryConfigs, eggsCategoryPage, itemSearch, partialAssortment, venuesPage } from "./fixtures.js";

describe("partial assortment parsing", () => {
  it("recognises loading_strategy partial and keeps the subcategory tree", () => {
    const menu = parseMenu(partialAssortment);
    assert.equal(menu.partial, true);
    assert.equal(menu.items.size, 0);
    const dairy = menu.categories.find((c) => c.slug === "milk-dairy-eggs-93")!;
    const eggs = menu.categories.find((c) => c.slug === "eggs-99")!;
    assert.equal(eggs.parent_id, dairy.id);
    assert.ok(dairy.subcategory_ids.includes(eggs.id));
  });

  it("merges items from a category page and a search response", () => {
    const menu = parseMenu(partialAssortment);
    const fromCat = mergeItems(menu, eggsCategoryPage);
    assert.ok(fromCat.length >= 3);
    const fromSearch = mergeItems(menu, itemSearch);
    assert.equal(fromSearch[0]!.name, "Nikiforou 12 Large Barn Eggs");
    assert.ok(menu.items.size >= fromCat.length);
  });

  it("unit prices and sold-by-weight items are explicit", () => {
    const menu = parseMenu(partialAssortment);
    const items = mergeItems(menu, itemSearch);
    const eggs = items.find((i) => i.name === "Nikiforou 12 Large Barn Eggs")!;
    assert.deepEqual(priceFields(eggs, "EUR"), { price: "4.45 EUR", price_minor: 445, pack: "12 pcs", unit_price: "0.37 EUR/pc" });
    const beet = items.find((i) => i.name.startsWith("Beetroot Fresh"))!;
    const pb = priceFields(beet, "EUR");
    assert.equal(pb.sold_by_weight, true);
    assert.equal(pb.price_per_kg, "1.70 EUR");
    assert.equal(pb.step, "1000 g");
    assert.equal(pb.price_minor, 170);
    const halloumi = items.find((i) => i.name.includes("Halloumi"));
    if (halloumi) {
      const ph = priceFields(halloumi, "EUR");
      assert.equal(ph.price_per_kg, "19.80 EUR");
      assert.equal(ph.price_minor, 495, "250 g step of a 19.80/kg item");
    }
  });

  it("extracts unit-price text from descriptions", () => {
    assert.equal(unitPriceFromText("Fresh tomatoes. Price 2,49€/kg approx."), "2,49€/kg");
    assert.equal(unitPriceFromText("Τιμή ανά κιλό: 3.50"), "Τιμή ανά κιλό: 3.50");
    assert.equal(unitPriceFromText("Plain description"), undefined);
  });
});

describe("venue status", () => {
  it("closed venues: open_now false + opens + can_schedule, no misleading delivers flag", () => {
    const [open, closed] = venuesFromPage(venuesPage).map((v) => venueSummary(v)!);
    assert.equal(open!.open_now, true);
    assert.equal(open!.kind, "grocery");
    assert.equal(open!.delivers_now, true);
    assert.equal(closed!.open_now, false);
    assert.equal(closed!.delivers_now, undefined);
    assert.equal(closed!.status, "Closed");
    assert.match(String(closed!.opens), /Opens/);
    assert.equal(closed!.can_schedule, true);
    assert.ok(!("online" in closed!) && !("delivers" in closed!));
  });
});

describe("get_menu / get_venue over MCP for a partial grocery venue", () => {
  let dir: string;
  let client: Client;
  const paths: string[] = [];
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
  const fetchImpl: FetchLike = async (url) => {
    const u = new URL(url);
    paths.push(`${u.pathname}`);
    const p = u.pathname;
    if (p.endsWith("/static")) return json({ venue: { id: "v", slug: "wolt-market-limassol-west1", name: "Wolt Market", currency: "EUR", country: "CYP", product_line: "grocery" } });
    if (p.includes("/dynamic/")) return json({ venue: { id: "v", online: true, open_status: { is_open: true, value: "Open" }, delivery_configs: deliveryConfigs }, venue_raw: {} });
    if (p.endsWith("/assortment")) return json(partialAssortment);
    if (p.endsWith("/assortment/items/search")) return json(itemSearch);
    if (p.endsWith("/categories/slug/eggs-99")) return json(eggsCategoryPage);
    if (p.includes("/categories/slug/")) return json({ category: { id: "x", slug: p.split("/").pop() }, categories: [], items: [], options: [], metadata: { next_page_token: null, page: 1 } });
    return new Response("{}", { status: 500 });
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!r.isError, r.content[0]?.text ?? "tool error");
    return JSON.parse(r.content[0]!.text) as Record<string, any>; // test-only loose access
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "wolt-mcp-grocery-"));
    const cfg = { ...loadConfig({}), stateDir: dir, defaultLat: 34.66, defaultLon: 33.0 };
    const tokens = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl });
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, new WoltService(new WoltClient(cfg, tokens, fetchImpl), cfg), tokens);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "t", version: "0" });
    await client.connect(b);
  });
  after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("no filter: compact category tree with all subcategory slugs, never a raw dump", async () => {
    const r = await call("get_menu", { venue_slug: "wolt-market-limassol-west1" });
    assert.ok(!("raw" in r));
    const dairy = r.categories.find((c: { slug: string }) => c.slug === "milk-dairy-eggs-93");
    assert.deepEqual(dairy.subcategories, ["fresh-milk-95", "eggs-99"]);
    assert.match(r.loading, /partial/);
  });

  it("query uses the in-venue search endpoint", async () => {
    const r = await call("get_menu", { venue_slug: "wolt-market-limassol-west1", query: "eggs", limit: 3 });
    assert.equal(r.search, "Wolt in-venue search");
    assert.equal(r.items[0].name, "Nikiforou 12 Large Barn Eggs");
    assert.equal(r.items[0].unit_price, "0.37 EUR/pc");
    assert.ok(paths.some((p) => p.endsWith("/items/search")));
  });

  it("category: a leaf is fetched directly, a parent fetches its subcategories", async () => {
    const leaf = await call("get_menu", { venue_slug: "wolt-market-limassol-west1", category: "eggs-99" });
    assert.ok(leaf.items.length >= 3);
    const parent = await call("get_menu", { venue_slug: "wolt-market-limassol-west1", category: "milk-dairy-eggs" });
    assert.deepEqual(parent.fetched_subcategories, ["fresh-milk-95", "eggs-99"]);
    assert.ok(parent.items.length >= 3);
  });

  it("get_item works for an item only known from a category page", async () => {
    const r = await call("get_item", { venue_slug: "wolt-market-limassol-west1", item_id: (eggsCategoryPage.items[0] as { id: string }).id });
    assert.ok(r.name);
  });

  it("get_venue shows schedulable time slots", async () => {
    const r = await call("get_venue", { venue_slug: "wolt-market-limassol-west1" });
    const sched = r.scheduled_delivery[0];
    assert.equal(sched.schedule, "time_slot");
    assert.ok(sched.days[0].slots[0].includes("–"));
  });
});
