import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WoltClient } from "../client.js";
import { loadConfig } from "../config.js";
import { mergeItems, parseMenu, type Menu } from "../format.js";
import { PrefStore } from "../prefs.js";
import { WoltService } from "../service.js";
import { fallbackQueries, itemFlags, lineStatus, parseLine, rankCandidates, suggestQuantity, type RankContext } from "../shopping.js";
import { fitToCap } from "../toolkit.js";
import { orderLines, resolveLine, venueSlugFromUrl } from "../tools-lists.js";
import { type FetchLike, TokenStore } from "../tokens.js";
import { registerTools } from "../tools.js";
import { searches, tree } from "./fixtures-ranking.js";

describe("shopping-list line parsing", () => {
  it("quantity, size, ranges and pack counts", () => {
    assert.deepEqual(parseLine("domestos x2"), { line: "domestos x2", query: "domestos", tokens: ["domesto"], words: ["domestos"], quantity: 2, size: undefined });
    assert.deepEqual(parseLine("pork mince 0.5 kg").size, { unit: "g", min: 500, max: 500 });
    assert.equal(parseLine("pork mince 0.5 kg").query, "pork mince");
    assert.deepEqual(parseLine("milk 2 l").size, { unit: "ml", min: 2000, max: 2000 });
    assert.deepEqual(parseLine("eggs 12").size, { unit: "pcs", min: 12, max: 12 });
    assert.deepEqual(parseLine("rubbish bags 70–90 l").size, { unit: "ml", min: 70000, max: 90000 });
    assert.equal(parseLine("bananas 2").quantity, 2);
    assert.equal(parseLine("2x greek yoghurt").quantity, 2);
    assert.deepEqual(parseLine("beef for stew").tokens, ["beef", "stew"]);
  });

  it("fallback queries for literal-minded search", () => {
    assert.deepEqual(fallbackQueries(parseLine("liquid laundry detergent lavender")), ["laundry detergent", "detergent"]);
    assert.ok(fallbackQueries(parseLine("rubbish bags")).includes("garbage bags"));
    assert.equal(fallbackQueries(parseLine("beef for stew"))[0], "beef stew");
  });
});

function menuWith(resp: unknown): { menu: Menu; items: ReturnType<typeof mergeItems> } {
  const menu = parseMenu(tree);
  return { menu, items: mergeItems(menu, resp) };
}
const ctx = (menu: Menu, over: Partial<RankContext> = {}): RankContext => ({ menu, avoid: [], favourites: [], ...over });

describe("ranking on real search results", () => {
  it("cat litter: no Schweppes / glitter glue, litter first", () => {
    const { menu, items } = menuWith(searches.catLitter);
    const c = rankCandidates(parseLine("cat litter"), items, ctx(menu));
    assert.match(c[0]!.item.name, /litter/i);
    assert.ok(c.every((x) => /litter/i.test(x.item.name)), c.map((x) => x.item.name).join(" | "));
  });

  it("Dream Curls shampoo beats its conditioner", () => {
    const { menu, items } = menuWith(searches.shampoo);
    const c = rankCandidates(parseLine("John Frieda Dream Curls shampoo"), items, ctx(menu));
    assert.match(c[0]!.item.name, /dream curls.*shampoo/i);
  });

  it("synonyms: rubbish bags -> garbage / bin bags", () => {
    const { menu, items } = menuWith(searches.rubbish);
    const c = rankCandidates(parseLine("rubbish bags 70-90 l"), items, ctx(menu));
    assert.ok(c.length > 0);
    assert.match(c[0]!.item.name, /garbage|bin|rubbish|trash/i);
  });

  it("beef for stew: cubes, and cat food is pushed down", () => {
    const { menu, items } = menuWith(searches.beef);
    const c = rankCandidates(parseLine("beef for stew"), items, ctx(menu));
    assert.match(c[0]!.item.name, /beef cubes/i);
    const catFood = c.findIndex((x) => /cat food/i.test(x.item.name));
    assert.ok(catFood === -1 || catFood > 0);
  });

  it("dishes and drinks lose to the ingredient; status found", () => {
    const shrimp = menuWith(searches.frozenShrimp);
    const s = rankCandidates(parseLine("frozen shrimp"), shrimp.items, ctx(shrimp.menu));
    assert.ok(!/meal|pasta/i.test(s[0]!.item.name), s[0]!.item.name);
    const ban = menuWith(searches.bananas);
    const b = rankCandidates(parseLine("bananas"), ban.items, ctx(ban.menu));
    assert.match(b[0]!.item.name, /^bananas/i);
    assert.equal(lineStatus(b), "found");
    const sc = menuWith(searches.sourCream);
    const c = rankCandidates(parseLine("sour cream"), sc.items, ctx(sc.menu));
    assert.ok(!/pringles|crisps|pretzel/i.test(c[0]!.item.name), c[0]!.item.name);
  });

  it("pack size hints: milk 2 l, butter 250 g (not peanut butter)", () => {
    const m = menuWith(searches.milk);
    assert.match(rankCandidates(parseLine("milk 2 l"), m.items, ctx(m.menu))[0]!.item.name, /2\s?l/i);
    const b = menuWith(searches.butter);
    const top = rankCandidates(parseLine("butter 250 g"), b.items, ctx(b.menu))[0]!.item.name;
    assert.match(top, /250/);
    assert.ok(!/peanut/i.test(top));
  });

  it("favourites win and make the line found; avoided brands drop", () => {
    const { menu, items } = menuWith(searches.catLitter);
    const other = items.find((i) => /litter/i.test(i.name) && !/10000/.test(i.name))!;
    const c = rankCandidates(parseLine("cat litter"), items, ctx(menu, { favourites: [{ item_id: other.id, name: other.name }] }));
    assert.equal(c[0]!.item.id, other.id);
    assert.equal(c[0]!.favourite, true);
    assert.equal(lineStatus(c), "found");
    const avoidFirst = rankCandidates(parseLine("cat litter"), items, ctx(menu))[0]!.item.name.split(" ").slice(0, 2).join(" ").toLowerCase();
    const d = rankCandidates(parseLine("cat litter"), items, ctx(menu, { avoid: [avoidFirst] }));
    assert.ok(!d[0]!.item.name.toLowerCase().includes(avoidFirst) || d.every((x) => x.item.name.toLowerCase().includes(avoidFirst)));
  });

  it("not_found and weighted quantities", () => {
    const { menu, items } = menuWith(searches.catLitter);
    const none = rankCandidates(parseLine("caviar"), items, ctx(menu));
    assert.equal(lineStatus(none), "not_found");
    const ban = menuWith(searches.bananas);
    const bananas = ban.items.find((i) => i.weight)!;
    assert.deepEqual(suggestQuantity(parseLine("bananas 1.5 kg"), bananas), { grams: 1500 });
    assert.deepEqual(suggestQuantity(parseLine("bananas"), bananas), { grams: bananas.weight!.grams_per_step });
  });

  it("flags: sold by weight, expiring soon, promo, alcohol", () => {
    const ban = menuWith(searches.bananas);
    const w = ban.items.find((i) => i.weight)!;
    assert.ok(itemFlags(w, []).includes("sold_by_weight"));
    const any = ban.items[0]!;
    assert.ok(itemFlags(any, ["Expiring Soon Products"]).includes("expiring_soon"));
    assert.ok(itemFlags({ ...any, raw: { ...any.raw, original_price: any.price + 100 } }, []).includes("promo"));
    assert.ok(itemFlags({ ...any, alcohol_permille: 50 }, []).includes("alcohol"));
  });
});

describe("preferences, reorder mapping, size cap", () => {
  it("preferences persist atomically and normalise avoid words", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wolt-mcp-prefs-"));
    try {
      const a = new PrefStore(dir);
      a.update((p) => {
        p.avoid.push(" Glitter ", "glitter");
        p.favourites["v"] = [{ item_id: "i1", name: "Shampoo", label: "usual shampoo" }];
        p.default_address = { id: "a1", lat: 1, lon: 2 };
      });
      const b = new PrefStore(dir);
      assert.deepEqual(b.get().avoid, ["glitter"]);
      assert.equal(b.favouritesFor("v")[0]!.label, "usual shampoo");
      b.update((p) => {
        p.favourites["v"] = [];
      });
      assert.deepEqual(new PrefStore(dir).get().favourites, {});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("order details -> reorder lines; venue slug from venue_url", () => {
    assert.equal(venueSlugFromUrl("https://wolt.com/en/cyp/city/venue/some-store-1"), "some-store-1");
    const lines = orderLines({
      items: [
        { id: "i1", name: "Eggs 12", count: 2, end_amount: 890, options: [] },
        { id: "i2", name: "Pizza", count: 1, end_amount: 1200, options: [{ id: "o1", name: "Size", values: [{ id: "v1", name: "L", count: 1 }] }] },
        { id: "i3", name: "Tomatoes", count: 1, end_amount: 400, weighted_item_info: { count: 1, purchased_weight_in_grams: 1500 } },
      ],
    });
    assert.deepEqual(lines.map((l) => [l.item_id, l.count, l.grams, l.selections.length, l.paid_minor]), [
      ["i1", 2, undefined, 0, 890],
      ["i2", 1, undefined, 1, 1200],
      ["i3", 1, 1500, 0, 400],
    ]);
  });

  it("a passed deadline stops new searches and reports why", async () => {
    const fakeSvc = {
      prefs: { get: () => ({ avoid: [], favourites: {} }), favouritesFor: () => [] },
      searchItems: () => {
        throw new Error("must not search");
      },
    } as unknown as WoltService;
    const r = await resolveLine(fakeSvc, "v", parseMenu(tree), parseLine("milk"), { useFavourites: true, deadline: Date.now() - 1 });
    assert.equal(r.status, "not_found");
    assert.match(String(r.error), /time budget/);
  });

  it("results over the cap are shortened with *_more counts", () => {
    const big = { lines: Array.from({ length: 400 }, (_, i) => ({ n: i, text: "x".repeat(200) })) };
    const fitted = fitToCap(big, 10_000) as { lines: unknown[]; lines_more: number; truncated: string };
    assert.ok(JSON.stringify(fitted).length <= 10_000);
    assert.equal(fitted.lines.length + fitted.lines_more, 400);
    assert.match(fitted.truncated, /Narrow/);
  });
});

describe("resolve_list and get_order over MCP (fake Wolt)", () => {
  it("one call resolves several lines; active order shows the courier", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wolt-mcp-resolve-"));
    const searchesByQ: Record<string, unknown> = { "cat litter": searches.catLitter, milk: searches.milk, bananas: searches.bananas };
    const fetchImpl: FetchLike = async (url, init) => {
      const u = new URL(url);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (u.host === "authentication.wolt.com") return json({ access_token: "at", refresh_token: "rt2", expires_in: 1800 });
      if (u.pathname.endsWith("/static")) return json({ venue: { id: "v1", slug: "store", name: "Store", currency: "EUR", country: "CYP" } });
      if (u.pathname.endsWith("/assortment")) return json(tree);
      if (u.pathname.endsWith("/items/search")) return json(searchesByQ[(JSON.parse(String(init?.body)) as { q: string }).q] ?? { items: [], categories: [] });
      if (u.pathname.startsWith("/v2/order_details/purchase_tracking/"))
        return json({ expires_in_seconds: 5, drivers: [{ delivering_your_order: true, delivery_eta: { $date: 1800000000000 }, heading: 90, location: [33.1, 34.7], vehicle: "car" }], order_details: { status: "ready", delivery_eta: { $date: 1800000000000 } } });
      if (u.pathname.startsWith("/v2/order_details/purchase/"))
        return json({ order_id: "p1", status: "ready", venue_name: "Store", currency: "EUR", total_price: 1000, items: [{ id: "i1", name: "Eggs", count: 1, end_amount: 445 }] });
      return new Response("{}", { status: 500 });
    };
    try {
      const cfg = { ...loadConfig({}), stateDir: dir, defaultLat: 34.7, defaultLon: 33.0 };
      const tokens = new TokenStore({ stateDir: dir, envRefreshToken: "rt1", fetchImpl });
      const server = new McpServer({ name: "t", version: "0" });
      registerTools(server, new WoltService(new WoltClient(cfg, tokens, fetchImpl), cfg), tokens);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      const client = new Client({ name: "t", version: "0" });
      await client.connect(b);
      await client.listTools(); // makes the client validate structuredContent against the advertised outputSchema
      const r = (await client.callTool({ name: "resolve_list", arguments: { venue_slug: "store", lines: ["cat litter", "milk 2 l", "bananas 1 kg", "caviar"] } })) as {
        structuredContent?: Record<string, any>; // test-only loose access
        content: Array<{ text: string }>;
      };
      const out = r.structuredContent!;
      assert.equal(out.lines.length, 4);
      assert.match(out.lines[0].candidates[0].name, /litter/i);
      assert.equal(out.lines[3].status, "not_found");
      assert.ok(out.basket_ops.some((o: { grams?: number }) => o.grams === 1000), JSON.stringify(out.basket_ops));
      assert.ok(r.content[0]!.text.length < 8000);
      const o = (await client.callTool({ name: "get_order", arguments: { purchase_id: "p1" } })) as { content: Array<{ text: string }> };
      const order = JSON.parse(o.content[0]!.text) as Record<string, any>; // test-only loose access
      assert.equal(order.active, true);
      assert.deepEqual(order.courier, { vehicle: "car", on_the_way: true, eta: new Date(1800000000000).toISOString(), location: { lon: 33.1, lat: 34.7 }, heading: 90 });
      assert.equal(order.poll_after_s, 30);
      const { tools } = await client.listTools();
      for (const t of tools) {
        assert.ok(t.title, `${t.name} has a title`);
        assert.ok(t.annotations && typeof t.annotations.readOnlyHint === "boolean", `${t.name} has annotations`);
      }
      const { prompts } = await client.listPrompts();
      assert.deepEqual(prompts.map((p) => p.name).sort(), ["compare_stores", "reorder_usual", "weekly_groceries"]);
      await client.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
