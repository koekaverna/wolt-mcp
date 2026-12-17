/**
 * Task-level tools: shopping list -> products at one venue (resolve_list), the same list across venues
 * (compare_venues), a past order -> basket operations (reorder), local preferences, and MCP prompts.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { WoltAuthError } from "./errors.js";
import { arr, clip, compact, get, isObj, moneyText, num, oid, priceFields, priced, str, type Menu, type MenuItem, type Obj } from "./format.js";
import { offeredSlots } from "./schedule.js";
import { savedAddress, type WoltService } from "./service.js";
import {
  type Candidate,
  type Favourite,
  type LineStatus,
  type ParsedLine,
  fallbackQueries,
  favouriteFits,
  itemFlags,
  lineStatus,
  parseLine,
  rankCandidates,
  suggestQuantity,
} from "./shopping.js";
import { LOCAL_WRITE, READ_ONLY, latLon, mapPool, venueSlug, type ToolOptions, wrap as baseWrap, STDIO_TOOL_OPTIONS } from "./toolkit.js";
import type { WoltAuth } from "./tokens.js";

export interface LineResult {
  parsed: ParsedLine;
  status: LineStatus;
  candidates: Candidate[];
  queries: string[];
  error?: string;
}

const linesSchema = z
  .array(z.string().min(1).max(120))
  .min(1)
  .max(60)
  .describe('Free-text lines, e.g. ["milk 2 l", "domestos x2", "pork mince 0.5 kg", "John Frieda Dream Curls shampoo"]. Quantity: x2 / 2x; size: 500 g, 2 l, 12 (pieces)');

/** Search + rank one line at one venue; favourites short-circuit the search. */
export interface ResolveOpts {
  category?: string;
  useFavourites: boolean;
  /** epoch ms after which no new searches start (keeps one tool call under the client's request timeout) */
  deadline?: number;
}

const BUDGET_EXCEEDED = "time budget exceeded (Wolt answered slowly, probably rate limiting); retry this line later";

export async function resolveLine(svc: WoltService, slug: string, menu: Menu, line: ParsedLine, opts: ResolveOpts): Promise<LineResult> {
  const prefs = svc.prefs.get();
  const favourites: Favourite[] = opts.useFavourites ? svc.prefs.favouritesFor(slug) : [];
  const ctx = { menu, avoid: prefs.avoid, favourites, category: opts.category };
  const fits = favourites.filter((f) => favouriteFits(f, line));
  if (fits.length) {
    const m = await svc.ensureItems(slug, fits.map((f) => f.item_id));
    const items = fits.map((f) => m.items.get(f.item_id)).filter((i): i is MenuItem => !!i && i.available);
    if (items.length) {
      const c = rankCandidates(line, items, ctx);
      if (c.length) return { parsed: line, status: "found", candidates: c, queries: [] };
    }
  }
  const queries = [line.query];
  if (opts.deadline && Date.now() > opts.deadline) return { parsed: line, status: "not_found", candidates: [], queries, error: BUDGET_EXCEEDED };
  let items = await svc.searchItems(slug, line.query);
  let c = rankCandidates(line, items, ctx);
  if (c.length < 2) {
    for (const q of fallbackQueries(line)) {
      if (opts.deadline && Date.now() > opts.deadline) break;
      queries.push(q);
      const more = await svc.searchItems(slug, q);
      const seen = new Set(items.map((i) => i.id));
      items = [...items, ...more.filter((i) => !seen.has(i.id))];
      c = rankCandidates(line, items, ctx);
      if (c.length >= 3) break;
    }
  }
  return { parsed: line, status: lineStatus(c), candidates: c, queries };
}

export async function resolveAll(
  svc: WoltService,
  slug: string,
  lines: string[],
  opts: ResolveOpts,
): Promise<{ menu: Menu; results: LineResult[] }> {
  const { menu } = await svc.menu(slug);
  const parsed = lines.map(parseLine);
  const results = await mapPool(parsed, 3, async (p) => {
    try {
      return await resolveLine(svc, slug, menu, p, opts);
    } catch (e) {
      return { parsed: p, status: "not_found" as LineStatus, candidates: [], queries: [p.query], error: (e as Error).message.slice(0, 200) };
    }
  });
  return { menu, results };
}

function candidateView(c: Candidate, currency: string | undefined): Obj {
  const pf = priceFields(c.item, currency);
  return compact({
    item_id: c.item.id,
    name: c.item.name,
    price: pf.price,
    price_minor: pf.price_minor,
    pack: pf.pack ?? pf.step,
    unit_price: pf.unit_price ?? (pf.price_per_kg ? `${pf.price_per_kg}/kg` : undefined),
    flags: c.flags.length ? c.flags : undefined,
    favourite: c.favourite,
  });
}

/** Same product listed twice under different ids (seen live): keep the first. */
function dedupe(c: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return c.filter((x) => {
    const k = `${x.item.name.toLowerCase()}|${x.item.price}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Estimated cost of buying `line` as `item` (packs x price, or grams x price per kg). */
function lineCost(line: ParsedLine, item: MenuItem): { minor: number; add: Obj } {
  const q = suggestQuantity(line, item);
  if (q.grams !== undefined && item.weight) return { minor: Math.round((item.weight.price_per_kg * q.grams) / 1000), add: { item_id: item.id, grams: q.grams } };
  return { minor: item.price * (q.count ?? 1), add: { item_id: item.id, count: q.count ?? 1 } };
}

const candidateOut = z.looseObject({ item_id: z.string(), name: z.string() });
const resolveOutput = z.looseObject({
  venue_slug: z.string(),
  lines: z.array(
    z.looseObject({
      n: z.number(),
      line: z.string(),
      status: z.enum(["found", "ambiguous", "not_found"]),
      candidates: z.array(candidateOut).optional(),
    }),
  ),
  summary: z.looseObject({ found: z.number(), ambiguous: z.number(), not_found: z.number() }),
});

export function registerListTools(server: McpServer, svc: WoltService, tokens: WoltAuth, opts: ToolOptions = STDIO_TOOL_OPTIONS): void {
  const wrap = <A>(name: string, fn: (args: A) => Promise<unknown>, structured = false) => baseWrap<A>(name, fn, structured, opts.loginHint);
  const client = svc.client;
  const wrapAuth = <A>(name: string, fn: (args: A) => Promise<unknown>, structured = false) =>
    wrap<A>(
      name,
      async (args: A) => {
        if (!(await tokens.isConfigured())) throw new WoltAuthError(`This tool needs a logged-in Wolt session, and there is none. ${opts.loginHint}`);
        return fn(args);
      },
      structured,
    );

  // ------------------------------------------------------------------ resolve_list

  server.registerTool(
    "resolve_list",
    {
      title: "Match a shopping list at one store",
      description:
        "Turn a free-text shopping list into products at ONE venue in a single call (anonymous). Per line: status found | ambiguous | not_found, " +
        "the best candidates (price, pack, unit price, flags such as sold_by_weight / expiring_soon / promo / only_N_left / alcohol) " +
        "ranked by our own relevance filter on top of Wolt's search, preferring the user's favourites and skipping avoided brands. " +
        "`basket_ops` is ready to pass to update_basket (found lines only; resolve ambiguous ones with the user first).",
      inputSchema: {
        venue_slug: venueSlug,
        lines: linesSchema,
        candidates: z.number().int().min(1).max(5).default(3).describe("Candidates per line"),
        category: z.string().optional().describe("Only products whose category (or parent) name contains this, e.g. \"Vegetables\""),
        use_favourites: z.boolean().default(true),
      },
      outputSchema: resolveOutput,
      annotations: READ_ONLY,
    },
    wrap(
      "resolve_list",
      async ({ venue_slug, lines, candidates, category, use_favourites }) => {
        const ref = await svc.venueRef(venue_slug);
        const { results } = await resolveAll(svc, venue_slug, lines, { category, useFavourites: use_favourites, deadline: Date.now() + 40_000 });
        const ops: Obj[] = [];
        let est = 0;
        const out = results.map((r, i) => {
          const top = r.candidates[0];
          let add: Obj | undefined;
          if (top && r.status !== "not_found") {
            const cost = lineCost(r.parsed, top.item);
            est += cost.minor;
            add = cost.add;
            if (r.status === "found") ops.push({ action: "add", ...cost.add });
          }
          return compact({
            n: i + 1,
            line: r.parsed.line,
            status: r.status,
            quantity: r.parsed.quantity > 1 ? r.parsed.quantity : undefined,
            candidates: dedupe(r.candidates)
              .slice(0, r.status === "found" && r.candidates[0]?.favourite ? 1 : candidates)
              .map((c) => candidateView(c, ref.currency)),
            add,
            hint:
              r.status === "not_found"
                ? `nothing relevant for "${r.parsed.query}"${r.queries.length > 1 ? ` (also tried: ${r.queries.slice(1).join(", ")})` : ""}; try other words, the local language, or get_menu(category)`
                : undefined,
            error: r.error,
          });
        });
        const count = (s: LineStatus) => results.filter((r) => r.status === s).length;
        return compact({
          venue: ref.name,
          venue_slug: ref.slug,
          currency: ref.currency,
          lines: out,
          summary: { found: count("found"), ambiguous: count("ambiguous"), not_found: count("not_found") },
          ...priced("estimated_total", est, ref.currency),
          basket_ops: ops,
          next: "Ask the user about ambiguous/not_found lines, then call update_basket(venue_slug, operations=basket_ops + their choices) once.",
        });
      },
      true,
    ),
  );

  // ------------------------------------------------------------------ compare_venues

  server.registerTool(
    "compare_venues",
    {
      title: "Compare a shopping list across stores",
      description:
        "Price the same shopping list at 2-5 venues (anonymous): per venue the chosen product per line, subtotal, missing lines, " +
        "a like-for-like subtotal over the lines every venue has, delivery fee, order minimum, open status and the next delivery slots. " +
        "Uses the same matching as resolve_list. Slow-ish (one search per line per venue, paced).",
      inputSchema: {
        venue_slugs: z.array(z.string().min(1)).min(2).max(5),
        lines: linesSchema,
        ...latLon,
      },
      outputSchema: z.looseObject({
        venues: z.array(z.looseObject({ venue_slug: z.string(), found: z.number() })),
        lines: z.number(),
      }),
      annotations: READ_ONLY,
    },
    wrap(
      "compare_venues",
      async ({ venue_slugs, lines, lat, lon }) => {
        let loc: { lat: number; lon: number } | undefined;
        try {
          loc = await svc.locate(lat, lon);
        } catch {
          loc = undefined;
        }
        const deadline = Date.now() + 45_000;
        const per: Array<{ slug: string; ref?: Awaited<ReturnType<WoltService["venueRef"]>>; results: LineResult[]; dyn?: unknown; error?: string }> = [];
        for (const slug of venue_slugs) {
          try {
            const [ref, res, dyn] = await Promise.all([
              svc.venueRef(slug),
              resolveAll(svc, slug, lines, { useFavourites: true, deadline }),
              client.venueDynamic(slug, loc?.lat, loc?.lon).catch(() => undefined),
            ]);
            per.push({ slug, ref, results: res.results, dyn });
          } catch (e) {
            per.push({ slug, results: [], error: (e as Error).message.slice(0, 300) });
          }
        }
        const picks = per.map((v) => v.results.map((r) => (r.status === "not_found" ? undefined : r.candidates[0])));
        const common = lines.map((_, i) => per.every((v, vi) => !v.error && picks[vi]![i]));
        const venues = per.map((v, vi) => {
          if (v.error || !v.ref) return { venue_slug: v.slug, found: 0, error: v.error };
          const cur = v.ref.currency;
          let subtotal = 0;
          let like = 0;
          const chosen: string[] = [];
          const missing: string[] = [];
          v.results.forEach((r, i) => {
            const c = picks[vi]![i];
            if (!c) {
              missing.push(r.error ? `${r.parsed.line} (search failed)` : r.parsed.line);
              return;
            }
            const cost = lineCost(r.parsed, c.item).minor;
            subtotal += cost;
            if (common[i]) like += cost;
            const fl = c.flags.filter((f) => f !== "sold_by_weight");
            chosen.push(`${i + 1}. ${r.parsed.line} -> ${c.item.name} = ${moneyText(cost, cur)}${r.status === "ambiguous" ? " (?)" : ""}${fl.length ? ` [${fl.join(",")}]` : ""}`);
          });
          const d = v.dyn;
          const cfgs = arr(get(d, "venue.delivery_configs"));
          const slots = offeredSlots(cfgs, "homedelivery").slice(0, 3);
          return compact({
            venue_slug: v.slug,
            venue: v.ref.name,
            found: v.results.length - missing.length,
            ...priced("subtotal", subtotal, cur),
            ...priced("like_for_like_subtotal", like, cur),
            ...priced("delivery_fee", get(d, "venue_raw.delivery_specs.original_delivery_price"), cur),
            ...priced("order_minimum", get(d, "order_minimum") ?? get(d, "venue_raw.delivery_specs.order_minimum_no_surcharge"), cur),
            open_now: get(d, "venue.delivery_open_status.is_open") === true || get(d, "venue.open_status.is_open") === true,
            status: str(get(d, "venue.open_status.value")),
            next_slots: slots.length ? slots.map((s) => `${s.day} ${s.formatted}`) : undefined,
            missing: missing.length ? missing : undefined,
            search_errors: v.results.some((r) => r.error) ? `${v.results.filter((r) => r.error).length} searches failed (e.g. ${v.results.find((r) => r.error)!.error}); retry later` : undefined,
            picks: chosen,
          });
        });
        const ranked = venues
          .filter((v) => typeof (v as Obj).like_for_like_subtotal_minor === "number")
          .sort((a, b) => ((a as Obj).like_for_like_subtotal_minor as number) - ((b as Obj).like_for_like_subtotal_minor as number));
        return compact({
          lines: lines.length,
          like_for_like_lines: common.filter(Boolean).length,
          cheapest_like_for_like: ranked[0] ? (ranked[0] as Obj).venue_slug : undefined,
          venues,
          note: "(?) = ambiguous match; subtotals use 1 pack per line unless the line says x2 etc., and grams for sold-by-weight items. Delivery fees are the venue's base fee for your location; checkout_preview gives exact totals.",
        });
      },
      true,
    ),
  );

  // ------------------------------------------------------------------ reorder

  server.registerTool(
    "reorder",
    {
      title: "Rebuild a basket from a past order",
      description:
        "Turn a past order (purchase_id from list_orders) into update_basket operations at the same venue (requires login). Reports items " +
        "that are unavailable now (with replacement candidates) and price changes. Nothing is written: pass `operations` to update_basket.",
      inputSchema: { purchase_id: z.string().min(1) },
      annotations: READ_ONLY,
    },
    wrapAuth("reorder", async ({ purchase_id }) => {
      const resp = await client.orderDetails(purchase_id);
      const d = arr(get(resp, "order_details"))[0] ?? get(resp, "results") ?? resp;
      const slug = venueSlugFromUrl(str(get(d, "venue_url")));
      if (!slug) throw new Error("could not find the venue of this order (no venue_url); use resolve_list with the item names instead");
      const ref = await svc.venueRef(slug);
      const lines = orderLines(d);
      const menu = await svc.ensureItems(slug, lines.map((l) => l.item_id));
      const operations: Obj[] = [];
      const changed: string[] = [];
      const unavailable: Obj[] = [];
      const skipped: string[] = [];
      for (const l of lines) {
        const item = menu.items.get(l.item_id);
        // the carrier-bag fee shows up as an order line ("Bag"); Wolt adds it again at checkout
        if (!item && /^(bags?|carrier bags?|plastic bags?)$/i.test(l.name.trim())) {
          skipped.push(`${l.name} (bag fee, added by Wolt at checkout)`);
          continue;
        }
        if (!item || !item.available) {
          unavailable.push({ name: l.name, item_id: l.item_id, count: l.count, grams: l.grams });
          continue;
        }
        const op: Obj = { action: "add", item_id: l.item_id, name: clip(item.name, 60) };
        if (item.weight) op.grams = l.grams ?? item.weight.grams_per_step * l.count;
        else op.count = l.count;
        if (l.selections.length) op.selections = l.selections;
        operations.push(op);
        const now = item.weight ? Math.round((item.weight.price_per_kg * (op.grams as number)) / 1000) : item.price * l.count;
        if (l.paid_minor !== undefined && l.paid_minor > 0 && Math.abs(now - l.paid_minor) / l.paid_minor > 0.02 && !l.selections.length) {
          changed.push(`${item.name}: was ${moneyText(l.paid_minor, ref.currency)}, now ${moneyText(now, ref.currency)}`);
        }
      }
      // replacement candidates for unavailable items (one search each, max 8)
      const replacements = await mapPool(unavailable.slice(0, 8), 2, async (u) => {
        const r = await resolveLine(svc, slug, menu, parseLine(String(u.name)), { useFavourites: true }).catch(() => undefined);
        return compact({ ...u, replacements: r?.candidates.slice(0, 2).map((c) => candidateView(c, ref.currency)) });
      });
      return compact({
        venue: ref.name,
        venue_slug: slug,
        order_lines: lines.length,
        operations,
        price_changes: changed.length ? changed : undefined,
        unavailable: replacements.length ? replacements : undefined,
        skipped: skipped.length ? skipped : undefined,
        next: "Show changes to the user, then call update_basket(venue_slug, operations) once (add replacements they choose).",
      });
    }),
  );

  // ------------------------------------------------------------------ preferences

  server.registerTool(
    "get_preferences",
    {
      title: "Preferences and saved addresses",
      description:
        `${opts.mode === "http" ? "Your preferences (stored encrypted on the connector server, per Wolt account)" : "Local preferences"}: default delivery address (used when lat/lon or address_id are not given), usual products per venue (favourites), ` +
        "and words/brands to avoid. When logged in, also lists the saved Wolt addresses (address_id for update_preferences / checkout_preview).",
      inputSchema: {},
      outputSchema: z.looseObject({
        favourites: z.record(z.string(), z.array(z.looseObject({ item_id: z.string(), name: z.string() }))).optional(),
        avoid: z.array(z.string()).optional(),
      }),
      annotations: READ_ONLY,
    },
    wrap(
      "get_preferences",
      async () => {
        const p = svc.prefs.get();
        let addresses: Obj[] | undefined;
        let note: string | undefined;
        if (await tokens.isConfigured()) {
          addresses = await savedAddresses().catch((e: unknown) => {
            note = `could not load saved addresses: ${(e as Error).message.slice(0, 200)}`;
            return undefined;
          });
        } else note = "not logged in: saved addresses are not shown (see auth_status)";
        return compact({
          default_address: p.default_address ? compact({ address_id: p.default_address.id, label: p.default_address.label, address: p.default_address.address }) : undefined,
          favourites: p.favourites,
          avoid: p.avoid,
          addresses,
          note,
        });
      },
      true,
    ),
  );

  server.registerTool(
    "update_preferences",
    {
      title: "Change preferences",
      description:
        `Update ${opts.mode === "http" ? "your" : "local"} preferences in one call: default_address_id (one of the saved addresses), add/remove favourites ` +
        "({venue_slug, item_id, label?}; label is what the user calls it, e.g. \"usual shampoo\"), add/remove avoided words or brands. " +
        (opts.mode === "http"
          ? "Stored encrypted on the connector server for this Wolt account only (deleted by the logout tool); never sent to Wolt."
          : "Stored on this computer only; never sent to Wolt."),
      inputSchema: {
        default_address_id: z.string().optional(),
        add_favourites: z.array(z.object({ venue_slug: z.string().min(1), item_id: z.string().min(1), label: z.string().max(60).optional() })).max(50).optional(),
        remove_favourites: z.array(z.object({ venue_slug: z.string().min(1), item_id: z.string().min(1) })).max(50).optional(),
        add_avoid: z.array(z.string().min(2).max(40)).max(30).optional(),
        remove_avoid: z.array(z.string()).max(30).optional(),
      },
      annotations: { ...LOCAL_WRITE, openWorldHint: true },
    },
    wrap("update_preferences", async (a) => {
      let address: { id: string; label?: string; address?: string; lat: number; lon: number } | undefined;
      if (a.default_address_id) {
        if (!(await tokens.isConfigured())) throw new WoltAuthError(`Choosing a default address needs a login. ${opts.loginHint}`);
        const list = await savedAddressesRaw();
        const found = list.find((x) => str(get(x, "id")) === a.default_address_id);
        if (!found) throw new Error(`address_id ${a.default_address_id} is not one of the saved addresses (see get_preferences)`);
        address = savedAddress(found);
        if (!address) throw new Error("that address has no coordinates");
      }
      const favs: Array<{ slug: string; fav: Favourite }> = [];
      for (const f of a.add_favourites ?? []) {
        const m = await svc.ensureItems(f.venue_slug, [f.item_id]);
        const item = m.items.get(f.item_id);
        if (!item) throw new Error(`item ${f.item_id} not found (or not available now) at ${f.venue_slug}`);
        favs.push({ slug: f.venue_slug, fav: compact({ item_id: f.item_id, name: item.name, label: f.label }) as Favourite });
      }
      const p = svc.prefs.update((x) => {
        if (address) x.default_address = address;
        for (const { slug, fav } of favs) {
          const list = (x.favourites[slug] ??= []);
          const i = list.findIndex((y) => y.item_id === fav.item_id);
          if (i >= 0) list[i] = fav;
          else list.push(fav);
        }
        for (const r of a.remove_favourites ?? []) x.favourites[r.venue_slug] = (x.favourites[r.venue_slug] ?? []).filter((y) => y.item_id !== r.item_id);
        x.avoid.push(...(a.add_avoid ?? []));
        const rm = new Set((a.remove_avoid ?? []).map((s) => s.toLowerCase()));
        x.avoid = x.avoid.filter((s) => !rm.has(s.toLowerCase()));
      });
      return compact({
        default_address: p.default_address ? compact({ address_id: p.default_address.id, label: p.default_address.label, address: p.default_address.address }) : undefined,
        favourites: p.favourites,
        avoid: p.avoid,
      });
    }),
  );

  async function savedAddressesRaw(): Promise<unknown[]> {
    const resp = await client.deliveryInfo();
    const list = get(resp, "results");
    if (!Array.isArray(list)) throw new Error("unexpected saved-addresses response");
    return list;
  }

  async function savedAddresses(): Promise<Obj[]> {
    const def = svc.prefs.get().default_address?.id;
    return (await savedAddressesRaw()).map((a) =>
      compact({
        address_id: str(get(a, "id")),
        label: str(get(a, "alias")) ?? str(get(a, "label_type")),
        address: str(get(a, "location.address")),
        city: str(get(a, "location.city")),
        country: str(get(a, "location.country")),
        default: str(get(a, "id")) === def ? true : undefined,
      }),
    );
  }

  // ------------------------------------------------------------------ prompts

  server.registerPrompt(
    "weekly_groceries",
    {
      title: "Weekly groceries from a list",
      description: "Turn a shopping list into a Wolt basket at one store, ready to check out in the Wolt app.",
      argsSchema: {
        list: z.string().describe("The shopping list, one item per line or comma-separated"),
        venue: z.string().optional().describe("Store slug; if omitted, ask or pick from find_venues(kind=grocery)"),
      },
    },
    ({ list, venue }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Build my Wolt grocery basket${venue ? ` at ${venue}` : ""} from this list:\n${list}\n\n` +
              "Short path: 1) if no store is given, find_venues(kind=\"grocery\") and ask me; 2) resolve_list(venue_slug, lines) ONCE for the whole list; " +
              "3) show me a compact table, and ask only about ambiguous / not_found lines; 4) update_basket(venue_slug, operations) ONCE with basket_ops plus my answers " +
              "(weighted items by grams); 5) checkout_preview for the total and delivery slots. I will pay in the Wolt app myself - do not place the order. " +
              "Offer to save products I confirm as favourites (update_preferences).",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "reorder_usual",
    {
      title: "Reorder the usual",
      description: "Rebuild a basket from my last order at a store.",
      argsSchema: { venue: z.string().optional().describe("Store slug or name; default: the most recent order") },
    },
    ({ venue }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Reorder my usual${venue ? ` from ${venue}` : ""}: list_orders, take the most recent delivered order${venue ? " at that store" : ""}, ` +
              "reorder(purchase_id), show me unavailable items (with replacements) and price changes, then update_basket once and checkout_preview. " +
              "I will check out in the Wolt app myself.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "compare_stores",
    {
      title: "Compare stores for a list",
      description: "Where is my shopping list cheapest, and who can deliver soonest?",
      argsSchema: {
        list: z.string().describe("The shopping list"),
        venues: z.string().optional().describe("Comma-separated store slugs (2-5); default: pick from find_venues(kind=grocery)"),
      },
    },
    ({ list, venues }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Compare these stores${venues ? ` (${venues})` : ""} for my list:\n${list}\n\n` +
              "Use compare_venues once (if no stores are given, choose 3 from find_venues(kind=\"grocery\", open_only=false)). Summarise: like-for-like " +
              "subtotal, delivery fee, minimum, missing lines and the next delivery slot per store, and recommend one.",
          },
        },
      ],
    }),
  );
}

/** ".../venue/<slug>" -> slug */
export function venueSlugFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = url.match(/\/(?:venue|restaurant)\/([^/?#]+)/);
  return m?.[1];
}

export interface OrderLine {
  item_id: string;
  name: string;
  count: number;
  grams?: number;
  selections: Array<{ option_id: string; value_id: string; count: number }>;
  paid_minor?: number;
}

/** [OBSERVED] order_details items -> lines for reorder. */
export function orderLines(d: unknown): OrderLine[] {
  const out: OrderLine[] = [];
  for (const i of arr(get(d, "items"))) {
    const id = str(get(i, "id")) ?? oid(get(i, "id"));
    if (!id) continue;
    const selections: OrderLine["selections"] = [];
    for (const o of arr(get(i, "options"))) {
      const oidv = str(get(o, "id"));
      if (!oidv) continue;
      for (const v of arr(get(o, "values"))) {
        const vid = str(get(v, "id"));
        if (vid) selections.push({ option_id: oidv, value_id: vid, count: num(get(v, "count")) ?? 1 });
      }
    }
    out.push({
      item_id: id,
      name: clip(str(get(i, "name")), 120) ?? id,
      count: num(get(i, "count")) ?? 1,
      grams: num(get(i, "weighted_item_info.purchased_weight_in_grams")),
      selections,
      paid_minor: num(get(i, "end_amount")),
    });
  }
  return out;
}

export const _test = { candidateView, lineCost, isObj };
