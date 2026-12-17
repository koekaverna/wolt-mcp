/** Weighted items and delivery slots against fixtures captured live. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { lineTotal, linesFromServerBasket, resolveWeight, toBasketItemLine, toMenuItemLine } from "../basket.js";
import { WoltClient } from "../client.js";
import { loadConfig } from "../config.js";
import { mergeItems, parseMenu } from "../format.js";
import { offeredSlots, pickSlot } from "../schedule.js";
import { WoltService } from "../service.js";
import { type FetchLike, TokenStore } from "../tokens.js";
import { registerTools } from "../tools.js";
import { checkoutWithSlot, closedVenueDynamic, paymentTree, sentPlanWithSlot, weightedBasket, weightedItems } from "./fixtures-checkout.js";

const TOMATOES = "8f4f43b0786d429cdeeb9013";
const HALLOUMI = "f4ca7d538e2f5e803605ad14";

function menuWithWeighted() {
  const menu = parseMenu({ categories: [], items: [], options: [] });
  mergeItems(menu, weightedItems);
  return menu;
}

describe("weighted items", () => {
  it("parses the live basket and recomputes the line totals the server accepted", () => {
    const menu = menuWithWeighted();
    const [t, h] = linesFromServerBasket(weightedBasket, menu);
    assert.deepEqual(t!.weight, { input: "grams", steps: 1, grams: 2000 });
    assert.deepEqual(h!.weight, { input: "number_of_items", steps: 2, grams: 500 });
    assert.equal(lineTotal(t!, menu), 776);
    assert.equal(lineTotal(h!, menu), 845);
  });

  it("basket POST lines equal the body Wolt accepted live", () => {
    const menu = menuWithWeighted();
    const [t, h] = linesFromServerBasket(weightedBasket, menu);
    assert.deepEqual(toBasketItemLine(t!, menu), {
      id: TOMATOES, count: 1, name: "Tomatoes Local Produce 4255", price: 776, options: [], substitution_settings: { is_allowed: true },
      weighted_item_info: { count: 1, purchased_weight_in_grams: 2000, weighted_item_input_type: "grams" },
    });
    assert.deepEqual(toBasketItemLine(h!, menu), {
      id: HALLOUMI, count: 2, name: "KESES Talari Village Goat and Sheep Halloumi P.O.P 250g 259484", price: 845, options: [], substitution_settings: { is_allowed: true },
      weighted_item_info: { count: 2, purchased_weight_in_grams: 500, weighted_item_input_type: "number_of_items" },
    });
  });

  it("checkout menu_items equal the plan that priced live", () => {
    const menu = menuWithWeighted();
    const lines = linesFromServerBasket(weightedBasket, menu);
    const sent = (sentPlanWithSlot as { menu_items: Array<Record<string, unknown>> }).menu_items;
    lines.forEach((l, i) => {
      const m = toMenuItemLine(l, menu);
      for (const k of ["id", "count", "weighted", "options", "base_price", "end_amount", "category_id", "category_ids", "exclude_from_credits", "exclude_from_discounts", "exclude_from_discounts_min_basket", "alcohol_permille", "restrictions"]) {
        assert.deepEqual(m[k], sent[i]![k], `${l.item_id}.${k}`);
      }
    });
  });

  it("weight requests round to the step and respect max / balance", () => {
    const menu = menuWithWeighted();
    const t = menu.items.get(TOMATOES)!;
    const h = menu.items.get(HALLOUMI)!;
    assert.deepEqual(resolveWeight(t, { grams: 1400 }).weight, { input: "grams", steps: 1, grams: 1000 });
    assert.match(String(resolveWeight(t, { grams: 1400 }).note), /rounded to 1000 g/);
    assert.deepEqual(resolveWeight(t, { grams: 200 }).weight, { input: "grams", steps: 1, grams: 1000 });
    assert.match(String(resolveWeight(t, { grams: 4000 }).error), /at most 3000 g/);
    assert.deepEqual(resolveWeight(h, { steps: 3 }).weight, { input: "number_of_items", steps: 3, grams: 750 });
    assert.deepEqual(resolveWeight(h, { grams: 600 }).weight, { input: "number_of_items", steps: 2, grams: 500 });
  });
});

describe("delivery slots", () => {
  const slots = offeredSlots(closedVenueDynamic.venue.delivery_configs as unknown[], "homedelivery");
  it("lists offered slots of the delivery method", () => {
    assert.ok(slots.length >= 3);
    assert.equal(slots[0]!.day, "Tomorrow");
    assert.equal(slots[0]!.formatted, "09:30–10:30");
  });
  it("accepts first / exact start / date-time / day-time and rejects others with the offered list", () => {
    assert.equal(pickSlot(slots, "first").slot, slots[0]);
    assert.equal(pickSlot(slots, slots[1]!.start).slot, slots[1]);
    assert.equal(pickSlot(slots, "2026-11-17 10:30").slot?.start, "2026-11-17T10:30:00+02:00");
    assert.equal(pickSlot(slots, "tomorrow 09:30").slot, slots[0]);
    assert.match(String(pickSlot(slots, "tomorrow 03:00").error), /Offered: Tomorrow 09:30/);
    assert.match(String(pickSlot([], "first").error), /no schedulable/);
  });
});

describe("checkout_preview over MCP against a fake Wolt", () => {
  let dir: string;
  let client: Client;
  const reqs: Array<{ method: string; url: string; body: unknown }> = [];
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    const body = typeof init?.body === "string" && u.host !== "authentication.wolt.com" ? (JSON.parse(init.body) as unknown) : undefined;
    reqs.push({ method: init?.method ?? "GET", url: `${u.host}${u.pathname}`, body });
    const p = u.pathname;
    if (u.host === "authentication.wolt.com") return json({ access_token: "at", refresh_token: "rt2", expires_in: 1800 });
    if (u.host === "restaurant-api.wolt.com" && p === "/v2/purchases") throw new Error("purchase endpoint must never be called in tests");
    if (p.endsWith("/static")) return json({ venue: { id: "v1", slug: "sklavenitis-ypsonas", name: "Sklavenitis", currency: "EUR", country: "CYP", self_delivery: false, substitutions_enabled: true } });
    if (p.includes("/dynamic/")) return json(closedVenueDynamic);
    if (p.endsWith("/assortment")) return json({ loading_strategy: "partial", categories: [], items: [], options: [] });
    if (p.endsWith("/assortment/items")) return json(weightedItems);
    if (p === "/order-xp/v1/baskets/venue") return json(weightedBasket);
    if (p === "/v2/delivery/info") return json({ results: [{ id: "a".repeat(24), location: { user_coordinates: { type: "Point", coordinates: [33.01, 34.67] } } }] });
    if (u.host === "payment-service.wolt.com") return json(paymentTree);
    if (p === "/order-xp/web/v2/pages/checkout") return json(checkoutWithSlot);
    return json({ unexpected: p }, 500);
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: r.isError === true, text: r.content[0]!.text };
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "wolt-mcp-checkout-"));
    const cfg = { ...loadConfig({}), stateDir: dir };
    const tokens = new TokenStore({ stateDir: dir, envRefreshToken: "rt1", fetchImpl });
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

  it("closed venue without a slot: clear error listing slots, no checkout call", async () => {
    const r = await call("checkout_preview", { venue_slug: "sklavenitis-ypsonas", address_id: "a".repeat(24) });
    assert.equal(r.isError, true);
    assert.match(r.text, /closed now.*delivery_slot.*Tomorrow 09:30/s);
    assert.ok(!reqs.some((q) => q.url.endsWith("/pages/checkout")));
  });

  let checkoutId = "";
  it("with a slot: plan carries time_slot_order + delivery_config, weighted lines and the preselected method", async () => {
    const r = await call("checkout_preview", { venue_slug: "sklavenitis-ypsonas", address_id: "a".repeat(24), delivery_slot: "Tomorrow 09:30" });
    assert.equal(r.isError, false, r.text);
    const out = JSON.parse(r.text) as Record<string, any>; // test-only loose access
    checkoutId = out.checkout_id;
    assert.equal(out.payable_total_minor, 2423);
    assert.match(out.delivery_time, /scheduled: Tomorrow 09:30–10:30/);
    assert.equal(out.payment_method.payment_method, "revolutpay");
    assert.ok(out.rows.some((x: { label: string }) => x.label === "Reserved for weight-based items"));
    const plan = (reqs.filter((q) => q.url.endsWith("/pages/checkout")).at(-1)!.body as { purchase_plan: Record<string, unknown> }).purchase_plan;
    const slot = { time_slot_start: "2026-11-17T09:30:00+02:00", time_slot_end: "2026-11-17T10:30:00+02:00" };
    assert.deepEqual(plan.delivery_config, { method: "homedelivery", schedule: "time_slot", time_slot: slot });
    assert.deepEqual(plan.time_slot_order, slot);
    assert.deepEqual(plan.payment_methods, [{ type: "revolutpay", title: "Revolut Pay" }]);
    assert.deepEqual(plan.menu_items, (sentPlanWithSlot as Record<string, unknown>).menu_items);
  });

  it("there is no ordering tool at all", async () => {
    const { tools } = await client.listTools();
    assert.ok(!tools.some((t) => /order/.test(t.name) && !/^(list_orders|get_order|reorder)$/.test(t.name)), tools.map((t) => t.name).join(","));
    assert.ok(!reqs.some((q) => q.url.includes("/v2/purchases") || q.url.includes("/payment-plans/")));
  });
});
