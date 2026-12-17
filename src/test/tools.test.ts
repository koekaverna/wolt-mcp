/**
 * Tool handlers end-to-end over an in-memory MCP transport with a fake Wolt (no network).
 * Request/response shapes follow the [OBSERVED LIVE] sections of docs/wolt-api.md.
 */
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
import { WoltService } from "../service.js";
import { type FetchLike, TokenStore } from "../tokens.js";
import { registerTools } from "../tools.js";

const VENUE_ID = "v".repeat(24);
const ADDRESS_ID = "a".repeat(24);
const CARD_ID = "c".repeat(32);

interface Req {
  method: string;
  path: string;
  body: unknown;
}

function fakeWolt() {
  const reqs: Req[] = [];
  let basket: { id: string; items: unknown[] } | null = null;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" && u.host !== "authentication.wolt.com" ? (JSON.parse(init.body) as unknown) : undefined;
    reqs.push({ method, path: `${u.host}${u.pathname}`, body });
    const p = u.pathname;
    if (u.host === "authentication.wolt.com") return json(200, { access_token: "at", refresh_token: "rt-2", expires_in: 1800 });
    if (p.endsWith("/static")) return json(200, { venue: { id: VENUE_ID, slug: "pizzeria", name: "Pizzeria", currency: "EUR", country: "CYP", self_delivery: false } });
    if (p.includes("/dynamic/")) return json(200, { venue: { id: VENUE_ID }, venue_raw: { preestimate_total: { min: 15, max: 25 } } });
    if (p.endsWith("/assortment"))
      return json(200, {
        categories: [{ id: "cat", name: "Drinks", item_ids: ["i1"] }],
        items: [
          {
            id: "i1", name: "Cola", price: 250, disabled_info: null, alcohol_permille: 0, restrictions: [], product_hierarchy_tags: [], vat_percentage: 3, vat_percentage_decimal: "3",
            options: [{ id: "r", option_id: "size", name: "Size", prerequisite_values: [], multi_choice_config: { total_range: { min: 1, max: 1 } } }],
          },
        ],
        options: [{ id: "size", name: "Size", type: "choice", default_value: "s", values: [{ id: "s", name: "Small", price: 0 }, { id: "l", name: "Large", price: 50 }] }],
      });
    if (p === "/order-xp/v1/baskets/venue") return basket ? json(200, { ...basket, customer_comment: null, product_line: "restaurant" }) : new Response("null", { status: 404 });
    if (p === "/order-xp/v1/baskets" && method === "POST") {
      const b = body as { items: unknown[] };
      basket = { id: basket?.id ?? "basket-1", items: b.items };
      return json(200, { id: basket.id, venue_id: VENUE_ID });
    }
    if (p === "/order-xp/v1/baskets/bulk/delete") {
      basket = null;
      return new Response("null", { status: 200 });
    }
    if (p === "/v2/delivery/info")
      return json(200, { results: [{ id: ADDRESS_ID, alias: "Home", label_type: "home", location: { address: "Street 1", city: "Nicosia", country: "CYP", user_coordinates: { type: "Point", coordinates: [33.3, 35.1] } } }] });
    if (p === "/order-xp/web/v2/pages/checkout")
      // the doc's worked example: items 600 + delivery 185 + service fee 50 = 835; validation.delivery_price = 235 (delivery+service)
      return json(200, {
        id: "checkout-1",
        payable_amount: 835,
        purchase_validation: { end_amount: 835, delivery_price: 235, credits_amount: null, use_token: null, bag_fee: null, end_amount_rounding: null, discounts: [], surcharges: [], offers: [] },
        purchasing_disabled: null,
        call_to_action: { value: "Go to checkout", enabled: true, link: "GO_TO_CHECKOUT" },
        checkout_rows: [{ template: "amount_row", label: "Item subtotal", amount: "€6.00" }],
        telemetry: { delivery_price: 185, service_fee: 50, small_order_fee: 0 },
        offers: { selectable: [], applied: [] },
        delivery_configs: [{ method: "homedelivery", schedule: "standard", label: "Standard", estimate: { label: "15-25 min" }, price: null }],
        tip_config: { tip_options: [{ amount: 100, amount_label: "€1", is_popular: true }] },
      });
    if (u.host === "payment-service.wolt.com" && p === "/v1/payment-methods/checkout")
      return json(200, {
        root_element: {
          type: "list",
          children: [
            { type: "group", children: [{ type: "payment-method", method: { type: "card", id: CARD_ID, masked_number: "**** 1111", scheme: "visa" }, is_selected: false, is_enabled: true }] },
            { type: "group", children: [{ type: "payment-method", method: { type: "revolutpay" }, is_selected: true, is_enabled: true, is_default: true }] },
          ],
        },
      });
    return json(500, { unexpected: p });
  };
  return { fetchImpl, reqs, getBasket: () => basket };
}

describe("WoltService.locate", () => {
  it("falls back to the first saved Wolt address and keeps it as the default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wolt-mcp-locate-"));
    try {
      const w = fakeWolt();
      const cfg = { ...loadConfig({}), refreshToken: "rt-1", stateDir: dir };
      const tokens = new TokenStore({ stateDir: dir, envRefreshToken: "rt-1", fetchImpl: w.fetchImpl });
      const svc = new WoltService(new WoltClient(cfg, tokens, w.fetchImpl), cfg);
      assert.throws(() => svc.location(), /No location/);
      assert.deepEqual(await svc.locate(), { lat: 35.1, lon: 33.3 });
      assert.equal(svc.prefs.get().default_address?.id, ADDRESS_ID);
      assert.deepEqual(await svc.locate(1, 2), { lat: 1, lon: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still fails without a login", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wolt-mcp-locate-"));
    try {
      const w = fakeWolt();
      const cfg = { ...loadConfig({}), stateDir: dir };
      const tokens = new TokenStore({ stateDir: dir, envRefreshToken: undefined, fetchImpl: w.fetchImpl });
      const svc = new WoltService(new WoltClient(cfg, tokens, w.fetchImpl), cfg);
      await assert.rejects(svc.locate(), /No location/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("authenticated tools against a fake Wolt", () => {
  let dir: string;
  let client: Client;
  const w = fakeWolt();
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!res.isError, res.content[0]?.text ?? "tool error");
    return JSON.parse(res.content[0]!.text) as Record<string, any>; // test-only: loose access to tool JSON
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "wolt-mcp-tools-"));
    const cfg = { ...loadConfig({}), refreshToken: "rt-1", stateDir: dir };
    const tokens = new TokenStore({ stateDir: dir, envRefreshToken: "rt-1", fetchImpl: w.fetchImpl });
    const svc = new WoltService(new WoltClient(cfg, tokens, w.fetchImpl), cfg);
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, svc, tokens);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "t", version: "0" });
    await client.connect(b);
  });
  after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("get_preferences lists saved addresses; update_preferences sets the default address", async () => {
    const r = await call("get_preferences", {});
    assert.deepEqual(r.addresses[0], { address_id: ADDRESS_ID, label: "Home", address: "Street 1", city: "Nicosia", country: "CYP" });
    const u = await call("update_preferences", { default_address_id: ADDRESS_ID, add_avoid: ["Glitter"] });
    assert.equal(u.default_address.address_id, ADDRESS_ID);
    assert.deepEqual(u.avoid, ["glitter"]);
    const again = await call("get_preferences", {});
    assert.equal(again.addresses[0].default, true);
  });

  it("update_basket upserts with POST only (no delete) and sends line totals", async () => {
    const r1 = await call("update_basket", { venue_slug: "pizzeria", operations: [{ action: "add", item_id: "i1", count: 2, selections: [{ option_id: "size", value_id: "l" }] }] });
    assert.equal(r1.basket_id, "basket-1");
    const r2 = await call("update_basket", { venue_slug: "pizzeria", operations: [{ action: "add", item_id: "i1", selections: [{ option_id: "size", value_id: "l" }] }] });
    assert.equal(r2.basket_id, "basket-1");
    assert.equal(r2.items[0].count, 3);
    assert.equal(w.reqs.filter((q) => q.path.endsWith("/bulk/delete")).length, 0);
    const posts = w.reqs.filter((q) => q.method === "POST" && q.path === "consumer-api.wolt.com/order-xp/v1/baskets");
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1]!.body, {
      venue_id: VENUE_ID,
      currency: "EUR",
      items: [{ id: "i1", count: 3, name: "Cola", price: 900, options: [{ id: "r", values: [{ id: "l", count: 1, price: 50 }] }], substitution_settings: { is_allowed: true } }],
    });
  });

  it("checkout_preview sends the observed plan and does not double count the service fee", async () => {
    const r = await call("checkout_preview", { venue_slug: "pizzeria", address_id: ADDRESS_ID });
    const plan = (w.reqs.find((q) => q.path.endsWith("/pages/checkout"))!.body as { purchase_plan: Record<string, unknown> }).purchase_plan;
    assert.deepEqual(plan.venue, { id: VENUE_ID, country: "CYP", currency: "EUR", self_delivery: false, preorder_config: null });
    assert.deepEqual(plan.delivery, { delivery_coordinates: { latitude: 35.1, longitude: 33.3 }, delivery_info_id: ADDRESS_ID });
    assert.deepEqual(plan.delivery_config, { method: "homedelivery", schedule: "standard", time_slot: null });
    assert.deepEqual(plan.selected_offer_ids, []);
    assert.equal(plan.use_credits_and_tokens, true);
    assert.ok(!("use_promo_discount_ids" in plan));
    const pmReq = w.reqs.find((q) => q.path === "payment-service.wolt.com/v1/payment-methods/checkout")!.body as Record<string, unknown>;
    assert.equal(pmReq.venue_id, VENUE_ID);
    assert.equal(pmReq.country, "CYP");

    assert.equal(r.checkout_id, "checkout-1");
    assert.equal(r.payable_total_minor, 835);
    assert.equal(r.breakdown.delivery_fee, "1.85 EUR");
    assert.equal(r.breakdown.delivery_fee_minor, 185);
    assert.equal(r.breakdown.service_fee_minor, 50);
    assert.ok(!JSON.stringify(r.breakdown).includes("235"), "combined purchase_validation.delivery_price must not be shown as a fee");
    assert.deepEqual(
      r.payment_methods.map((m: { payment_method: string }) => m.payment_method),
      [CARD_ID, "revolutpay"],
    );
    assert.equal(r.can_checkout, true);
  });

  it("emptying the basket deletes it via bulk/delete", async () => {
    const r = await call("update_basket", { venue_slug: "pizzeria", operations: [{ action: "remove", item_id: "i1" }] });
    assert.equal(r.changed, true);
    assert.deepEqual(w.reqs.filter((q) => q.path.endsWith("/bulk/delete")).map((q) => q.body), [{ ids: ["basket-1"] }]);
    assert.equal(w.getBasket(), null);
    const g = await call("get_basket", { venue_slug: "pizzeria" });
    assert.equal(g.basket, null);
  });

  it("there is no place_order tool", async () => {
    const { tools } = await client.listTools();
    assert.ok(!tools.some((t) => t.name === "place_order"));
  });
});
