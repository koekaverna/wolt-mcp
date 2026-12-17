import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  type BasketLine,
  lineKey,
  lineTotal,
  linesFromServerBasket,
  priceLine,
  resolveSelections,
  resolveWeight,
  toBasketItemLine,
  toMenuItemLine,
} from "./basket.js";
import { HOW_TO_SET_TOKEN, LOGIN_STEPS, WoltApiError, WoltAuthError, redact } from "./errors.js";
import { parseMagicLink } from "./magiclink.js";
import { offeredSlots, pickSlot } from "./schedule.js";
import { itemFlags } from "./shopping.js";
import { registerListTools } from "./tools-lists.js";
import {
  arr,
  bool,
  clip,
  compact,
  date,
  findUrls,
  get,
  isObj,
  findCategory,
  priced,
  menuItemSummary,
  money,
  moneyText,
  num,
  oid,
  prune,
  str,
  venueSummary,
  venuesFromPage,
  type Menu,
  type MenuItem,
  type Obj,
} from "./format.js";
import { logInfo, quoteForLog } from "./log.js";
import { LOCAL_WRITE, READ_ONLY, fail, latLon, ok, venueSlug, type ToolOptions, wrap as baseWrap, STDIO_TOOL_OPTIONS } from "./toolkit.js";
import { AVAILABLE_PAYMENT_METHODS, type CheckoutPaymentMethod, type DeliverySlot, type VenueRef, WoltService, parsePaymentTree, planPaymentElement } from "./service.js";
import { MagicLinkError, type WoltAuth } from "./tokens.js";

const CHECKOUT_MAX_AGE_MS = 10 * 60_000;

const selectionSchema = z.object({
  option_id: z.string().describe("option_id from get_item"),
  value_id: z.string().describe("value_id from get_item"),
  count: z.number().int().min(1).optional().describe("How many of this value (default 1)"),
});

export function registerTools(server: McpServer, svc: WoltService, tokens: WoltAuth, opts: ToolOptions = STDIO_TOOL_OPTIONS): void {
  const wrap = <A>(name: string, fn: (args: A) => Promise<unknown>, structured = false) => baseWrap<A>(name, fn, structured, opts.loginHint);
  const client = svc.client;
  /** Like wrap(), but fails fast (no network) when no session is configured. */
  const wrapAuth = <A>(name: string, fn: (args: A) => Promise<unknown>) =>
    wrap<A>(name, async (args: A) => {
      if (!(await tokens.isConfigured())) {
        throw new WoltAuthError(`This tool needs a logged-in Wolt session, and there is none. ${opts.loginHint}`);
      }
      return fn(args);
    });

  registerListTools(server, svc, tokens, opts);

  // ------------------------------------------------------------------ discovery (anonymous)

  server.registerTool(
    "find_venues",
    {
      title: "Find restaurants and stores",
      description:
        "Venues that deliver to a location (anonymous). Without `query`: the full list (restaurants and/or stores) filtered locally by `filter`; " +
        "with `query`: Wolt's venue search (cuisine, chain or venue name). `kind`: restaurant | grocery (supermarkets, mini-markets) | " +
        "retail (all stores) | all. open_now=false venues are only closed right now (see `opens`, `can_schedule`). Returns slugs for the other tools.",
      inputSchema: {
        query: z.string().min(1).max(50).optional().describe("Free-text venue search (Wolt search)"),
        kind: z.enum(["restaurant", "grocery", "retail", "all"]).default("all"),
        filter: z.string().optional().describe("Local case-insensitive filter on name, tags, description and kind"),
        open_only: z.boolean().default(false).describe("Only venues open now"),
        sort: z.enum(["default", "rating", "estimate", "delivery_price"]).default("default"),
        limit: z.number().int().min(1).max(60).default(20),
        ...latLon,
      },
      annotations: READ_ONLY,
    },
    wrap("find_venues", async ({ query, lat, lon, kind, filter, open_only, sort, limit }) => {
      const loc = await svc.locate(lat, lon);
      let venues: Obj[];
      let city: string | undefined;
      if (query) {
        const page = await client.search(query, "venues", loc.lat, loc.lon);
        venues = venuesFromPage(page).map((it) => venueSummary(it)).filter((v): v is Obj => !!v);
        city = str(get(page, "city"));
        if (kind === "restaurant") venues = venues.filter((v) => v.kind === "restaurant");
        if (kind === "grocery") venues = venues.filter((v) => v.kind === "grocery");
        if (kind === "retail") venues = venues.filter((v) => v.kind !== "restaurant");
      } else {
        const pages = await Promise.all([
          kind === "restaurant" || kind === "all" ? svc.venueList(loc.lat, loc.lon) : undefined,
          kind !== "restaurant" ? svc.retailList(loc.lat, loc.lon) : undefined,
        ]);
        venues = pages.flatMap((p) => (p ? venuesFromPage(p) : [])).map((it) => venueSummary(it)).filter((v): v is Obj => !!v);
        if (kind === "grocery") venues = venues.filter((v) => v.kind === "grocery");
        city = str(get(pages[0] ?? pages[1], "city"));
      }
      const total = venues.length;
      if (open_only) venues = venues.filter((v) => v.open_now !== false);
      if (filter) {
        const f = filter.toLowerCase();
        venues = venues.filter((v) => [v.name, v.description, v.kind, ...(arr(v.tags) as string[])].some((x) => typeof x === "string" && x.toLowerCase().includes(f)));
      }
      const n = (v: unknown, d: number) => (typeof v === "number" ? v : d);
      if (sort === "rating") venues.sort((a, b) => n(b.rating, 0) - n(a.rating, 0));
      if (sort === "delivery_price") venues.sort((a, b) => n(a.delivery_price_minor, 1e9) - n(b.delivery_price_minor, 1e9));
      if (sort === "estimate") venues.sort((a, b) => n(parseInt(String(a.estimate_min), 10), 1e9) - n(parseInt(String(b.estimate_min), 10), 1e9));
      return compact({
        city,
        location: loc,
        total,
        matched: venues.length,
        venues: venues.slice(0, limit),
        more: venues.length > limit ? `${venues.length - limit} more; refine with filter/kind/open_only or raise limit` : undefined,
      });
    }),
  );

  const UNIT_TYPE: Record<string, string> = { "per-kg": "kg", "per-l": "l", "per-piece": "pc", "per-100g": "100 g", "per-100ml": "100 ml" };
  function sizeText(size: number | undefined, type: string | undefined): string | undefined {
    if (size === undefined || !type) return undefined;
    if (type === "number-of-pieces") return `${size} pcs`;
    if (type === "weight-in-grams") return size >= 1000 ? `${size / 1000} kg` : `${size} g`;
    if (type === "volume-in-milliliters") return size >= 1000 ? `${size / 1000} l` : `${size} ml`;
    return `${size} ${type}`;
  }

  server.registerTool(
    "search_products",
    {
      title: "Search products across venues",
      description:
        "Search dishes/products across ALL venues near a location (anonymous); one compact line per hit with price, pack size, " +
        "unit price and venue. For a shopping list at one store use resolve_list; to browse one venue use get_menu.",
      inputSchema: {
        query: z.string().min(1).max(50),
        ...latLon,
        limit: z.number().int().min(1).max(60).default(15),
      },
      annotations: READ_ONLY,
    },
    wrap("search_products", async ({ query, lat, lon, limit }) => {
      const loc = await svc.locate(lat, lon);
      const page = await client.search(query, "items", loc.lat, loc.lon);
      const items: Obj[] = [];
      let total = 0;
      for (const section of arr(get(page, "sections"))) {
        for (const it of arr(get(section, "items"))) {
          const mi = get(it, "menu_item");
          const det = get(it, "link.menu_item_details");
          if (!isObj(mi) && !isObj(det)) continue;
          total++;
          if (items.length >= limit) continue;
          const pick = (k: string) => get(det, k) ?? get(mi, k);
          const currency = str(pick("currency"));
          const up = num(get(det, "unit_price"));
          const upType = str(get(det, "unit_price_type"));
          const pack = sizeText(num(get(det, "unit_size")), str(get(det, "unit_size_type")));
          items.push(
            compact({
              name: str(pick("name")) ?? str(get(it, "title")),
              price: moneyText(num(pick("price")), currency),
              price_minor: num(pick("price")),
              pack: pack === "1 pcs" ? undefined : pack,
              unit_price: up !== undefined && upType && !(upType === "per-piece" && pack === "1 pcs") ? `${moneyText(up, currency)}/${UNIT_TYPE[upType] ?? upType}` : undefined,
              by_weight: get(det, "is_sold_by_weight") === true ? true : undefined,
              unavailable: get(mi, "is_available") === false ? true : undefined,
              venue: str(pick("venue_name")),
              venue_slug: str(get(det, "venue_slug")),
              item_id: str(pick("id")),
            }),
          );
        }
      }
      if (total === 0 && arr(get(page, "sections")).length === 0) return { items: [], raw: prune(page, 4) };
      return compact({ matched: total, shown: items.length, items, more: total > items.length ? `${total - items.length} more; raise limit or use resolve_list at one venue` : undefined });
    }),
  );

  /** [OBSERVED] dynamic delivery_configs[].tso_schedule: [{day, day_short, time_slots:[{time_slot_start,time_slot_end,time_slot_formatted}]}] */
  function scheduleView(cfgs: unknown[]): Obj[] {
    const out: Obj[] = [];
    for (const c of cfgs) {
      const days = arr(get(c, "tso_schedule"));
      if (!days.length) continue;
      out.push(
        compact({
          method: str(get(c, "method")),
          schedule: str(get(c, "schedule")),
          days: days
            .map((d) => {
              const slots = arr(get(d, "time_slots"));
              return compact({
                day: str(get(d, "day")),
                slots: slots.map((s) => str(get(s, "time_slot_formatted")) ?? `${str(get(s, "time_slot_start"))}–${str(get(s, "time_slot_end"))}`),
                first_start: str(get(slots[0], "time_slot_start")),
                discounted: slots.some((s) => get(s, "discount")) ? true : undefined,
              });
            })
            .filter((d) => arr(d.slots).length > 0)
            .slice(0, 4),
        }),
      );
    }
    return out;
  }

  server.registerTool(
    "get_venue",
    {
      title: "Venue details",
      description:
        "Venue details for a location (anonymous): open status and hours, delivery estimate, base delivery fee, order minimum " +
        "(small-order surcharge below it), delivery methods, schedulable delivery time slots (next days), payment methods. " +
        "Exact fees for a basket come from checkout_preview.",
      inputSchema: { venue_slug: venueSlug, ...latLon },
      annotations: READ_ONLY,
    },
    wrap("get_venue", async ({ venue_slug, lat, lon }) => {
      let loc: { lat: number; lon: number } | undefined;
      try {
        loc = await svc.locate(lat, lon);
      } catch {
        loc = undefined; // dynamic endpoint works without location
      }
      const [st, dy] = await Promise.all([svc.venueStatic(venue_slug), client.venueDynamic(venue_slug, loc?.lat, loc?.lon)]);
      const v = get(st, "venue");
      const vr = get(st, "venue_raw");
      const d = get(dy, "venue");
      const dr = get(dy, "venue_raw");
      const currency = str(get(v, "currency")) ?? str(get(dr, "currency"));
      if (!isObj(v) && !isObj(d)) return { raw: prune({ static: st, dynamic: dy }, 4) };
      const openStatus = get(d, "open_status");
      const deliveryOpen = get(d, "delivery_open_status");
      const cfgs = arr(get(d, "delivery_configs"));
      return compact({
        id: str(get(v, "id")) ?? str(get(d, "id")),
        slug: str(get(v, "slug")) ?? venue_slug,
        name: str(get(v, "name")),
        kind: str(get(v, "product_line")),
        address: [str(get(v, "address")), str(get(v, "post_code")), str(get(v, "city"))].filter(Boolean).join(", ") || undefined,
        country: str(get(v, "country")),
        currency,
        timezone: str(get(v, "timezone")),
        phone: str(get(v, "phone")),
        description: clip(str(get(v, "description")), 300),
        rating: num(get(v, "rating.score_raw")) ?? num(get(v, "rating.score")),
        rating_count: num(get(v, "rating.volume")),
        online: bool(get(d, "online")),
        alive: bool(get(dr, "alive")),
        is_open: bool(get(openStatus, "is_open")),
        open_status: str(get(openStatus, "value")),
        delivery_is_open: bool(get(deliveryOpen, "is_open")),
        delivery_status: str(get(deliveryOpen, "value")),
        next_open: str(get(openStatus, "next_open")),
        next_close: str(get(openStatus, "next_close")),
        delivery_enabled: bool(get(dr, "delivery_specs.delivery_enabled")),
        delivery_methods: arr(get(v, "delivery_methods")),
        delivery_options: cfgs.map((c) =>
          compact({ method: str(get(c, "method")), schedule: str(get(c, "schedule")), label: str(get(c, "label")), estimate: str(get(c, "estimate.label")) || undefined, ...priced("price", get(c, "price"), currency) }),
        ),
        scheduled_delivery: scheduleView(cfgs),
        preorder: prune(get(dr, "preorder_specs") ?? get(vr, "preorder_specs"), 3),
        estimate_min: get(dr, "preestimate_total") ? `${num(get(dr, "preestimate_total.min"))}-${num(get(dr, "preestimate_total.max"))}` : undefined,
        ...priced("delivery_fee", get(dr, "delivery_specs.original_delivery_price"), currency),
        ...priced("base_delivery_fee", get(dr, "delivery_specs.delivery_pricing.base_price"), currency),
        delivery_fee_note: "Fee depends on distance and basket size; checkout_preview gives the exact amount.",
        ...priced("order_minimum", get(dy, "order_minimum") ?? get(dr, "delivery_specs.order_minimum_no_surcharge"), currency),
        info: compact({
          order_minimum: str(get(v, "info.venue_info_order_minimum")),
          base_delivery_price: str(get(v, "info.venue_info_base_delivery_price")),
          service_fee: str(get(v, "info.venue_info_service_fee_description")) ?? str(get(v, "service_fee_short_description")),
        }),
        surcharges: prune(get(dr, "surcharges"), 3),
        discounts: arr(get(dr, "discounts"))
          .map((x) => str(get(x, "description")) ?? str(get(x, "title")) ?? str(get(x, "name")))
          .filter(Boolean),
        opening_times: arr(get(v, "opening_times_schedule")).map((o) => `${str(get(o, "day"))}: ${str(get(o, "formatted_times"))}`),
        payment_methods: arr(get(vr, "allowed_payment_methods")),
        food_tags: arr(get(vr, "food_tags")).slice(0, 8),
      });
    }),
  );

  // ------------------------------------------------------------------ menu (anonymous)

  function categoryTree(menu: Menu): Obj[] {
    const byId = new Map(menu.categories.map((c) => [c.id, c]));
    return menu.categories
      .filter((c) => !c.parent_id)
      .map((c) =>
        compact({
          slug: c.slug ?? c.id,
          name: c.name,
          items: menu.partial ? undefined : c.item_ids.length || undefined,
          // subcategory slugs (their names are readable from the slug); pass one as `category`
          subcategories: c.subcategory_ids.map((id) => byId.get(id)?.slug ?? id),
        }),
      );
  }

  server.registerTool(
    "get_menu",
    {
      title: "Venue menu / store products",
      description:
        "Menu or product catalogue of a venue (anonymous). `query`: search inside this venue (server-side, best for supermarkets; " +
        "returns the most relevant products first). `category`: a category or subcategory slug/name from the category tree. " +
        "Without either you get the category tree (slugs + subcategory slugs). Large stores load products per subcategory, so pick a subcategory " +
        "for full lists. Prices: pack price + pack size + unit price (per kg/l/pc); sold-by-weight items show price per kg and step size.",
      inputSchema: {
        venue_slug: venueSlug,
        category: z.string().optional(),
        query: z.string().optional(),
        include_unavailable: z.boolean().default(false),
        limit: z.number().int().min(1).max(200).default(40),
      },
      annotations: READ_ONLY,
    },
    wrap("get_menu", async ({ venue_slug, category, query, include_unavailable, limit }) => {
      const [{ menu }, ref] = await Promise.all([svc.menu(venue_slug), svc.venueRef(venue_slug).catch(() => undefined)]);
      const currency = ref?.currency;
      const catName = (it: MenuItem) => {
        const c = it.category_ids.map((id) => menu.categories.find((x) => x.id === id)).find((x) => x && x.parent_id) ?? menu.categories.find((x) => x.id === it.category_ids[0]);
        return c?.name;
      };
      const view = (it: MenuItem) => {
        const cats = it.category_ids.map((id) => menu.categories.find((x) => x.id === id)?.name).filter((x): x is string => !!x);
        return compact({ ...menuItemSummary(it, currency, query ? 80 : 110), flags: itemFlags(it, cats), category: query ? catName(it) : undefined });
      };
      const keep = (it: MenuItem) => include_unavailable || it.available;

      // ---- category selection
      let catItems: MenuItem[] | undefined;
      let catInfo: Obj | undefined;
      if (category) {
        const cat = findCategory(menu, category);
        if (!cat) return { venue_slug, error: `no category matches "${category}"`, categories: categoryTree(menu) };
        if (!menu.partial) {
          const ids = new Set<string>([cat.id, ...cat.subcategory_ids]);
          catItems = menu.categories.filter((c) => ids.has(c.id)).flatMap((c) => c.item_ids).map((id) => menu.items.get(id)).filter((x): x is MenuItem => !!x);
          catInfo = { category: cat.name, slug: cat.slug };
        } else {
          // Partial assortment: leaf categories are fetched one page set at a time; a parent's subcategories in turn.
          const byId = new Map(menu.categories.map((c) => [c.id, c]));
          const leaves = cat.subcategory_ids.length ? cat.subcategory_ids.map((id) => byId.get(id)).filter((c): c is NonNullable<typeof c> => !!c) : [cat];
          catItems = [];
          const fetched: string[] = [];
          const skipped: string[] = [];
          let listed = 0;
          for (const leaf of leaves) {
            if (catItems.length >= limit || fetched.length >= 6) {
              skipped.push(leaf.slug ?? leaf.id);
              continue;
            }
            const r = await svc.categoryItems(venue_slug, leaf.slug ?? leaf.id);
            fetched.push(leaf.slug ?? leaf.id);
            listed += r.listed;
            catItems.push(...r.items);
          }
          catInfo = compact({
            category: cat.name,
            slug: cat.slug,
            fetched_subcategories: cat.subcategory_ids.length ? fetched : undefined,
            not_fetched: skipped.length ? skipped : undefined,
            listed_by_store: listed || undefined,
            note: listed > catItems.length ? `${listed - catItems.length} listed products are not currently available` : undefined,
          });
        }
        catItems = [...new Map(catItems.map((i) => [i.id, i])).values()];
      }

      // ---- query
      if (query) {
        let hits: MenuItem[];
        let how = "Wolt in-venue search";
        try {
          hits = await svc.searchItems(venue_slug, query);
        } catch (e) {
          if (menu.partial) throw e;
          const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
          hits = [...menu.items.values()].filter((it) => tokens.every((t) => `${it.name} ${it.description ?? ""}`.toLowerCase().includes(t)));
          how = `local text match (search endpoint failed: ${(e as Error).message.slice(0, 120)})`;
        }
        if (catItems) {
          const allowed = new Set(catItems.map((i) => i.id));
          hits = hits.filter((h) => allowed.has(h.id));
        }
        hits = hits.filter(keep);
        return compact({
          venue_slug,
          currency,
          query,
          ...catInfo,
          matched: hits.length,
          shown: Math.min(limit, hits.length),
          search: how,
          items: hits.slice(0, limit).map(view),
          note: hits.length === 0 ? "No products found; try another wording or the local language (e.g. Greek in Cyprus)." : undefined,
        });
      }

      if (catItems) {
        const visible = catItems.filter(keep);
        return compact({ venue_slug, currency, ...catInfo, matched: visible.length, shown: Math.min(limit, visible.length), items: visible.slice(0, limit).map(view) });
      }

      // ---- no filter: whole small menus, otherwise the category tree
      const visible = [...menu.items.values()].filter(keep);
      if (menu.partial || visible.length > limit || visible.length === 0) {
        return compact({
          venue_slug,
          currency,
          loading: menu.partial ? "partial (products load per subcategory)" : undefined,
          total_items: menu.partial ? undefined : menu.items.size,
          categories: categoryTree(menu),
          hint: "Call get_menu again with `query` (search) or `category` (a slug above, preferably a subcategory slug).",
        });
      }
      const groups: Obj[] = [];
      const seen = new Set<string>();
      for (const c of menu.categories) {
        const items = c.item_ids
          .map((id) => menu.items.get(id))
          .filter((x): x is MenuItem => !!x && keep(x) && !seen.has(x.id));
        items.forEach((i) => seen.add(i.id));
        if (items.length) groups.push({ category: c.name, category_slug: c.slug, items: items.map(view) });
      }
      return { venue_slug, currency, matched: seen.size, menu: groups };
    }),
  );

  server.registerTool(
    "get_item",
    {
      title: "Product details and options",
      description:
        "Details and option groups of one menu item (size, toppings, sides...) with option_id/value_id, prices and constraints. " +
        "Use these ids in update_basket `selections`. Groups with min>=1 are required; `only_if` lists value ids that must be selected for the group to apply.",
      inputSchema: { venue_slug: venueSlug, item_id: z.string().min(1) },
      annotations: READ_ONLY,
    },
    wrap("get_item", async ({ venue_slug, item_id }) => {
      const [menu, ref] = await Promise.all([svc.ensureItems(venue_slug, [item_id]), svc.venueRef(venue_slug).catch(() => undefined)]);
      const it = menu.items.get(item_id);
      if (!it) throw new Error(`item ${item_id} not found at ${venue_slug} (unknown id, or not currently available)`);
      const currency = ref?.currency;
      return compact({
        ...menuItemSummary(it, currency, 400),
        flags: itemFlags(it, it.category_ids.map((id) => menu.categories.find((x) => x.id === id)?.name).filter((x): x is string => !!x)),
        options: undefined,
        option_groups: it.option_groups.map((g) =>
          compact({
            option_id: g.id,
            name: g.name,
            required: g.min > 0,
            min: g.min,
            max: g.max,
            max_per_value: g.max_single_selections,
            free_selections: g.free_selections || undefined,
            default_value_id: g.default_value,
            only_if: g.prerequisite_values,
            values: g.values.map((v) => compact({ value_id: v.id, name: v.name, price: v.price ? moneyText(v.price, currency) : undefined, price_minor: v.price || undefined, max: v.max })),
          }),
        ),
      });
    }),
  );

  // ------------------------------------------------------------------ account (authenticated)

  server.registerTool(
    "auth_status",
    {
      title: "Login status and how to log in",
      description:
        "Check whether the user is logged in to Wolt (refreshes the token if needed, calls /v1/user/me). " +
        "When not logged in, returns step-by-step login instructions to relay to the user. No token values are shown.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap("auth_status", async () => {
      const before = await tokens.describe();
      if (!before.configured) return { ...before, logged_in: false, login_instructions: opts.mode === "stdio" ? LOGIN_STEPS : [opts.loginHint] };
      return { ...(await tokens.describe()), logged_in: true, user: await accountSummary() };
    }),
  );

  async function accountSummary(): Promise<Obj> {
    const me = await client.userMe();
    const u = get(me, "user") ?? me;
    return compact({
      id: oid(get(u, "_id")) ?? oid(get(u, "id")),
      first_name: str(get(u, "name.first_name")) ?? str(get(u, "first_name")),
      country: str(get(u, "country")),
      language: str(get(u, "language")),
      raw_keys: isObj(u) && !get(u, "name.first_name") && !get(u, "first_name") ? Object.keys(u).slice(0, 40) : undefined,
    });
  }

  if (opts.mode === "stdio") {
    server.registerTool(
      "login_with_magic_link",
      {
        title: "Log in with email link",
        description:
          "Log in to Wolt with the link from Wolt's login email (https://wolt.com/me/magic_login?...token=...) or its bare token. " +
          "The user requests the email on wolt.com themselves (captcha) and must copy the link WITHOUT opening it, since it is single-use. " +
          "Stores the session locally; replaces any previous session. Never repeat the link back to the user.",
        inputSchema: { link: z.string().min(1).max(4000).describe("The full login link copied from the email, or just its token") },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ link }): Promise<CallToolResult> => {
        let token: string;
        try {
          token = parseMagicLink(link).token;
        } catch (e) {
          return fail(`login_with_magic_link failed: ${(e as Error).message}`);
        }
        try {
          await tokens.loginWithMagicToken(token);
        } catch (e) {
          const kind = e instanceof MagicLinkError ? e.kind : "error";
          return fail(`login_with_magic_link failed (${kind}): ${redact((e as Error).message, [token, link])}`);
        }
        try {
          return ok({ logged_in: true, user: await accountSummary() });
        } catch (e) {
          return ok({ logged_in: true, user: null, note: `session stored, but fetching the account failed: ${redact((e as Error).message, [token, link])}` });
        }
      },
    );

    server.registerTool(
      "logout",
      {
        title: "Log out (local)",
        description: "Forget the stored Wolt session on this machine (deletes the local token file). Does not contact Wolt or log out other devices.",
        inputSchema: {},
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      wrap("logout", async () => {
        const r = await tokens.logout();
        return compact({
          logged_out: true,
          ...r,
          note: r.env_token_set
            ? "WOLT_REFRESH_TOKEN is still set in the server environment; remove it, or it will be used again after a restart."
            : undefined,
        });
      }),
    );
  } else {
    server.registerTool(
      "logout",
      {
        title: "Disconnect and delete my data",
        description:
          "Disconnect this Wolt account from the server: revokes every connector token issued for it and deletes the stored Wolt session, " +
          "preferences and favourites. Wolt itself is not contacted. Afterwards the connector has to be connected again (new login link).",
        inputSchema: { confirm: z.literal(true).describe("Must be true: the user asked to disconnect") },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      wrap("logout", async () => {
        if (!opts.disconnect) throw new Error("disconnect is not available");
        return { disconnected: true, ...(await opts.disconnect()) };
      }),
    );
  }

  // ------------------------------------------------------------------ basket (authenticated)

  /** Read the venue's server basket and make sure all its items (plus `extraIds`) are in the cached menu. */
  async function readVenueBasket(ref: VenueRef, extraIds: string[] = []): Promise<{ basketId?: string; lines: BasketLine[]; raw: unknown; menu: Menu }> {
    // 404 + body null when there is no basket -> client returns null.
    const raw = await client.basketForVenue(ref.id);
    const ids = [...linesFromServerBasket(raw).map((l) => l.item_id), ...extraIds];
    const written = svc.writtenBaskets.get(ref.id);
    const recent = written && Date.now() - written.at < 60_000 ? written : undefined;
    const menu = await svc.ensureItems(ref.slug, [...ids, ...(recent?.lines.map((l) => l.item_id) ?? [])]).catch(async () => (await svc.menu(ref.slug)).menu);
    if (raw === null) {
      if (recent && recent.basketId) {
        logInfo(`basket GET for ${quoteForLog(ref.slug)} said "none" right after this process wrote it; using the written contents`);
        return { basketId: recent.basketId, lines: recent.lines.map((l) => ({ ...l })), raw: { id: recent.basketId, from: "local copy of last write" }, menu };
      }
      return { lines: [], raw, menu };
    }
    return { basketId: str(get(raw, "id")), lines: linesFromServerBasket(raw, menu), raw, menu };
  }

  function lineView(l: BasketLine, menu: Menu, currency: string): Obj {
    const menuItem = menu.items.get(l.item_id);
    const optNames = l.options.flatMap((o) => {
      const g = menuItem?.option_groups.find((x) => x.id === o.id);
      return o.values.map((v) => {
        const name = g?.values.find((x) => x.id === v.id)?.name ?? v.id;
        return v.count > 1 ? `${name} x${v.count}` : name;
      });
    });
    const total = lineTotal(l, menu);
    if (l.weight) {
      return compact({
        item_id: l.item_id,
        name: menuItem?.name ?? l.name,
        sold_by_weight: true,
        weight: `${l.weight.grams} g`,
        pieces: l.weight.input === "number_of_items" ? l.weight.steps : undefined,
        price_per_kg: moneyText(menuItem?.weight?.price_per_kg, currency),
        line_total: total !== undefined ? `~${moneyText(total, currency)} (billed by actual weight)` : undefined,
        line_total_minor: total,
        unavailable: menuItem && !menuItem.available ? true : undefined,
      });
    }
    const unit = priceLine(l, menu);
    return compact({
      item_id: l.item_id,
      name: menuItem?.name ?? l.name,
      count: l.count,
      options: optNames,
      selections: l.options.flatMap((o) => o.values.map((v) => ({ option_id: o.id, value_id: v.id, count: v.count }))),
      unit_price: moneyText(unit, currency),
      line_total: moneyText(total, currency),
      line_total_minor: total,
      unavailable: menuItem && !menuItem.available ? true : undefined,
    });
  }

  function basketSummary(lines: BasketLine[], menu: Menu, currency: string): Obj {
    let subtotal = 0;
    const items = lines.map((l) => {
      subtotal += lineTotal(l, menu) ?? 0;
      return lineView(l, menu, currency);
    });
    return compact({
      items,
      ...priced("subtotal_estimate", subtotal, currency),
      weighted_note: lines.some((l) => l.weight)
        ? "Weighted items are billed by actual weight; Wolt reserves extra (~20% seen live) for them at checkout."
        : undefined,
    });
  }

  server.registerTool(
    "get_basket",
    {
      title: "Get basket",
      description:
        "Show the server-side basket for one venue (venue_slug), or all baskets near a location when venue_slug is omitted. Requires login.",
      inputSchema: { venue_slug: venueSlug.optional(), ...latLon },
      annotations: READ_ONLY,
    },
    wrapAuth("get_basket", async ({ venue_slug, lat, lon }) => {
      if (venue_slug) {
        const ref = await svc.venueRef(venue_slug);
        const { basketId, lines, raw, menu } = await readVenueBasket(ref);
        if (raw === null) return { venue: ref.name, basket: null, note: "no basket for this venue" };
        if (!basketId && lines.length === 0) return { venue: ref.name, raw: prune(raw, 5) };
        return compact({
          venue: ref.name,
          venue_slug: ref.slug,
          basket_id: basketId,
          ...basketSummary(lines, menu, ref.currency),
          customer_comment: str(get(raw, "customer_comment")),
          note:
            lines.length === 0
              ? "basket exists but is empty (update_basket with clear: true deletes it)"
              : "Subtotal is computed from current menu prices; checkout_preview returns the server-priced total with fees.",
        });
      }
      const loc = await svc.locate(lat, lon);
      const page = await client.basketsPage(loc.lat, loc.lon);
      if (!Array.isArray(get(page, "baskets"))) return { raw: prune(page, 5) };
      return compact({
        baskets: arr(get(page, "baskets")).map((b) =>
          compact({
            basket_id: str(get(b, "id")),
            venue: str(get(b, "venue.name")),
            venue_slug: str(get(b, "venue.slug")),
            venue_id: str(get(b, "venue.id")),
            total: str(get(b, "total")),
            venue_available: bool(get(b, "venue.available")),
            items: arr(get(b, "items")).map((i) => compact({ item_id: str(get(i, "id")), name: str(get(i, "name")), count: num(get(i, "count")), available: bool(get(i, "is_available")) })),
            updated: date(get(b, "timestamp_updated")),
            expiry_notice: prune(get(b, "expiry_notice"), 2),
            next_step: str(get(b, "basket_call_to_action.link")),
          }),
        ),
        next_page_start_after_time: num(get(page, "start_after_time")),
      });
    }),
  );

  server.registerTool(
    "update_basket",
    {
      title: "Add, change or remove basket items",
      description:
        "Add, update or remove items in the user's basket for one venue (requires login). Each operation: " +
        "`add` (adds count; merges with an identical line), `set` (sets the count of the matching line; 0 removes it), `remove` (removes matching lines; without selections removes all lines of that item). " +
        "`selections` are option choices from get_item; required single-choice options fall back to the venue default. " +
        "Sold-by-weight items (get_menu shows sold_by_weight/step): give `grams` (target weight, rounded to the item's step) or `count` " +
        "(number of pieces/steps); add adds to the current weight, set replaces it. " +
        "`replace_all: true` starts from an empty basket; `clear: true` deletes this venue's basket (no operations needed). " +
        "Removing the last item deletes the basket. Several operations in one call are applied together. Does not place an order.",
      inputSchema: {
        venue_slug: venueSlug,
        operations: z
          .array(
            z.object({
              action: z.enum(["add", "set", "remove"]),
              item_id: z.string().min(1),
              count: z.number().int().min(0).max(99).optional().describe("add: how many to add (default 1); set: new count. Weighted items: number of pieces/steps"),
              grams: z.number().int().min(0).max(50000).optional().describe("Weighted items only: weight in grams (rounded to the item's step)"),
              selections: z.array(selectionSchema).optional(),
            }),
          )
          .default([]),
        replace_all: z.boolean().default(false),
        clear: z.boolean().default(false).describe("Delete this venue's basket"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    wrapAuth("update_basket", async ({ venue_slug, operations, replace_all, clear }) => {
      const ref = await svc.venueRef(venue_slug);
      if (clear) {
        const b = await readVenueBasket(ref);
        if (!b.basketId) return { venue: ref.name, deleted: false, note: "there was no basket for this venue" };
        await client.deleteBaskets([b.basketId]);
        svc.writtenBaskets.delete(ref.id);
        return { venue: ref.name, deleted: true, basket_id: b.basketId };
      }
      if (operations.length === 0) throw new Error("pass operations (add/set/remove) or clear: true");
      const current = await readVenueBasket(ref, operations.map((o) => o.item_id));
      const menu = current.menu;
      let lines: BasketLine[] = replace_all ? [] : current.lines.map((l) => ({ ...l }));
      const errors: string[] = [];
      const notes: string[] = [];

      for (const op of operations) {
        const item = menu.items.get(op.item_id);
        if (op.action === "remove") {
          if (op.selections?.length && item) {
            const r = resolveSelections(item, op.selections);
            const key = lineKey(op.item_id, r.options);
            const before = lines.length;
            lines = lines.filter((l) => lineKey(l.item_id, l.options) !== key);
            if (lines.length === before) notes.push(`remove: no line of ${item.name} with those options`);
          } else {
            const before = lines.length;
            lines = lines.filter((l) => l.item_id !== op.item_id);
            if (lines.length === before) notes.push(`remove: ${item?.name ?? op.item_id} was not in the basket`);
          }
          continue;
        }
        if (!item) {
          errors.push(`item ${op.item_id} not found at ${venue_slug} (unknown id, or not currently available)`);
          continue;
        }
        if (!item.available) {
          errors.push(`"${item.name}" is currently unavailable${item.disabled_reason && item.disabled_reason !== "unavailable" ? ` (${item.disabled_reason})` : ""}`);
          continue;
        }

        // ---- sold by weight: one line per item, quantity = weight
        if (item.weight) {
          if (op.selections?.length) {
            errors.push(`"${item.name}" is sold by weight and has no options`);
            continue;
          }
          const idx = lines.findIndex((l) => l.item_id === op.item_id);
          const prev = idx >= 0 ? lines[idx]!.weight : undefined;
          const gps = item.weight.grams_per_step;
          const reqGrams = op.grams ?? (op.count !== undefined ? op.count * gps : op.action === "add" ? gps : undefined);
          if (reqGrams === undefined) {
            errors.push(`"${item.name}": set needs grams or count`);
            continue;
          }
          const targetGrams = op.action === "add" ? (prev?.grams ?? 0) + reqGrams : reqGrams;
          if (targetGrams <= 0) {
            if (idx >= 0) lines.splice(idx, 1);
            continue;
          }
          const r = resolveWeight(item, { grams: targetGrams });
          if (r.error || !r.weight) {
            errors.push(r.error ?? `"${item.name}": invalid weight`);
            continue;
          }
          if (r.note) notes.push(r.note);
          const line: BasketLine = { item_id: op.item_id, count: r.weight.input === "number_of_items" ? r.weight.steps : 1, options: [], name: item.name, substitution_settings: { is_allowed: true }, weight: r.weight };
          if (idx >= 0) lines[idx] = { ...lines[idx]!, ...line, substitution_settings: lines[idx]!.substitution_settings };
          else lines.push(line);
          continue;
        }
        if (op.grams !== undefined) {
          errors.push(`"${item.name}" is not sold by weight; use count`);
          continue;
        }

        let matchIdx: number;
        let options: BasketLine["options"];
        let unit: number;
        if (op.action === "set" && !op.selections) {
          const same = lines.map((l, i) => [l, i] as const).filter(([l]) => l.item_id === op.item_id);
          if (same.length > 1) {
            errors.push(`set: "${item.name}" has ${same.length} lines with different options; pass selections to pick one`);
            continue;
          }
          if (same.length === 1) {
            matchIdx = same[0]![1];
            options = lines[matchIdx]!.options;
            unit = priceLine(lines[matchIdx]!, menu) ?? item.price;
          } else {
            const r = resolveSelections(item, []);
            if (r.errors.length) {
              errors.push(...r.errors.map((e) => `${item.name}: ${e}`));
              continue;
            }
            notes.push(...r.notes.map((n) => `${item.name}: ${n}`));
            options = r.options;
            unit = r.unitPrice;
            matchIdx = -1;
          }
        } else {
          const r = resolveSelections(item, op.selections ?? []);
          if (r.errors.length) {
            errors.push(...r.errors.map((e) => `${item.name}: ${e}`));
            continue;
          }
          notes.push(...r.notes.map((n) => `${item.name}: ${n}`));
          options = r.options;
          unit = r.unitPrice;
          const key = lineKey(op.item_id, options);
          matchIdx = lines.findIndex((l) => lineKey(l.item_id, l.options) === key);
        }

        const newCount = op.action === "add" ? (matchIdx >= 0 ? lines[matchIdx]!.count : 0) + (op.count ?? 1) : (op.count ?? 1);
        if (item.max_qty && newCount > item.max_qty) {
          errors.push(`"${item.name}": at most ${item.max_qty} per order`);
          continue;
        }
        if (newCount <= 0) {
          if (matchIdx >= 0) lines.splice(matchIdx, 1);
        } else if (matchIdx >= 0) {
          lines[matchIdx] = { ...lines[matchIdx]!, count: newCount, unit_price: unit };
        } else {
          lines.push({ item_id: op.item_id, count: newCount, options, name: item.name, unit_price: unit, substitution_settings: { is_allowed: true } });
        }
      }

      if (errors.length) {
        return { changed: false, errors, notes: notes.length ? notes : undefined, hint: "Nothing was written. Fix the operations (see get_item) and retry." };
      }

      // [OBSERVED] POST /baskets is an upsert (same basket id, item list replaced). An emptied basket is not
      // deleted by POSTing [] in the web client, so use bulk/delete for that.
      let basketId = current.basketId;
      let created: unknown = null;
      if (lines.length > 0) {
        created = await client.createBasket({ venue_id: ref.id, currency: ref.currency, items: lines.map((l) => toBasketItemLine(l, menu)) });
        basketId = str(get(created, "id")) ?? basketId;
        svc.writtenBaskets.set(ref.id, { basketId, lines: lines.map((l) => ({ ...l })), at: Date.now() });
      } else if (current.basketId) {
        await client.deleteBaskets([current.basketId]);
        svc.writtenBaskets.delete(ref.id);
        notes.push("basket emptied and deleted");
        basketId = undefined;
      }
      return compact({
        changed: true,
        venue: ref.name,
        basket_id: basketId,
        ...basketSummary(lines, menu, ref.currency),
        notes: notes.length ? notes : undefined,
        raw: created !== null && !get(created, "id") ? prune(created, 4) : undefined,
      });
    }),
  );


  // ------------------------------------------------------------------ checkout (authenticated)

  async function checkoutPaymentMethods(ref: VenueRef, deliveryMethod: string, lines: BasketLine[], menu: Menu): Promise<{ methods: CheckoutPaymentMethod[]; error?: string; raw?: unknown }> {
    const body = {
      venue_id: ref.id,
      available_methods: AVAILABLE_PAYMENT_METHODS,
      country: ref.country,
      delivery_method: deliveryMethod,
      user_xpay_has_supported_card: false,
      is_ftu: false,
      is_gift_order: false,
      items: lines.map((l) => {
        const raw = menu.items.get(l.item_id)?.raw;
        return {
          id: l.item_id,
          alcohol_permille: num(get(raw, "alcohol_permille")) ?? 0,
          product_hierarchy_tags: arr(get(raw, "product_hierarchy_tags")),
          vat_percentage: num(get(raw, "vat_percentage")) ?? null,
          vat_percentage_decimal: str(get(raw, "vat_percentage_decimal")) ?? null,
        };
      }),
    };
    try {
      const resp = await client.checkoutPaymentMethods(body);
      const methods = parsePaymentTree(resp);
      return methods.length ? { methods } : { methods, raw: prune(resp, 6) };
    } catch (e) {
      return { methods: [], error: (e as Error).message };
    }
  }

  function amountOf(v: unknown, currency: string): unknown {
    if (typeof v === "number") return moneyText(v, currency);
    if (typeof v === "string") return v;
    if (isObj(v) && isObj(v.price)) return amountOf(v.price, currency);
    if (isObj(v)) return str(v.formatted_amount) ?? str(v.formatted) ?? str(v.text) ?? str(v.value) ?? (num(v.amount) !== undefined ? moneyText(num(v.amount), currency) : prune(v, 2));
    return undefined;
  }

  server.registerTool(
    "checkout_preview",
    {
      title: "Checkout preview",
      description:
        "Server-priced checkout for the current basket of a venue: items, delivery fee, service fee, small-order fee, discounts, payable total, " +
        "delivery options, tip options, offers, and the payment methods selectable for this checkout. Does NOT place an order. " +
        "`delivery_slot` schedules delivery into one of the venue's offered slots (\"first\", \"Tomorrow 09:30\", \"2026-11-17 09:30\" or a " +
        "time_slot_start; see get_venue.scheduled_delivery); it is required when the venue is closed now. `payment_method` prices with that method " +
        "(default: the one Wolt preselects). The user completes the order in the Wolt app; this server cannot place orders. " +
        "Valid for 10 minutes; call again after any change (address, slot, tip, offers, basket, payment method). Requires login.",
      inputSchema: {
        venue_slug: venueSlug,
        delivery_method: z.enum(["homedelivery", "takeaway", "eatin"]).default("homedelivery"),
        address_id: z.string().optional().describe("Saved address id (get_preferences lists them). Default: the default address from preferences"),
        delivery_slot: z.string().optional().describe('Scheduled slot: "first", "Tomorrow 09:30", "YYYY-MM-DD HH:MM" or a time_slot_start'),
        payment_method: z.string().optional().describe("`payment_method` value from a previous preview (card id or wallet type such as cash)"),
        tip_minor: z.number().int().min(0).default(0).describe("Courier tip in minor units (e.g. 100 = 1.00 EUR)"),
        selected_offer_ids: z.array(z.string()).optional().describe("Offer ids from a previous preview's `offers.selectable`"),
        use_credits: z.boolean().default(true).describe("Apply Wolt credits/tokens if available (the web client sends true)"),
      },
      annotations: READ_ONLY,
    },
    wrapAuth("checkout_preview", async (a0) => {
      const a = { ...a0, address_id: a0.address_id ?? svc.prefs.get().default_address?.id };
      const ref = await svc.venueRef(a.venue_slug);
      const basket = await readVenueBasket(ref);
      const menu = basket.menu;
      if (basket.lines.length === 0) throw new Error(`basket for ${ref.name} is empty; add items with update_basket first`);

      let coords: { lat: number; lon: number } | undefined;
      if (a.delivery_method === "homedelivery") {
        if (!a.address_id) throw new Error("homedelivery needs address_id: pass one from get_preferences().addresses, or set a default with update_preferences(default_address_id)");
        const list = WoltService.addressList(await client.deliveryInfo()) ?? [];
        const addr = list.find((x) => WoltService.addressId(x) === a.address_id);
        if (!addr) throw new Error(`address_id ${a.address_id} not found among the saved addresses (see get_preferences)`);
        coords = WoltService.addressCoords(addr);
        if (!coords) throw new Error(`address ${a.address_id} has no user_coordinates/google_place_coordinates`);
      }

      // Anonymous dynamic page: open status, offered slots, standard estimate.
      const dyn = await client.venueDynamic(a.venue_slug, coords?.lat, coords?.lon).catch(() => undefined);
      const cfgs = arr(get(dyn, "venue.delivery_configs"));
      const openNow = a.delivery_method === "homedelivery" ? bool(get(dyn, "venue.delivery_open_status.is_open")) : bool(get(dyn, "venue.open_status.is_open"));
      const slots = offeredSlots(cfgs, a.delivery_method);
      let slot: DeliverySlot | undefined;
      if (a.delivery_slot) {
        const r = pickSlot(slots, a.delivery_slot);
        if (!r.slot) throw new Error(`delivery_slot: ${r.error}`);
        slot = r.slot;
      } else if (openNow === false) {
        throw new Error(
          `${ref.name} is closed now (${str(get(dyn, "venue.open_status.value")) ?? "closed"}), so delivery must be scheduled: pass delivery_slot ` +
            (slots.length ? `("first" = ${slots[0]!.day} ${slots[0]!.formatted}; others: ${slots.slice(1, 6).map((s) => `${s.day} ${s.formatted}`).join(", ")})` : "(but no slots are offered right now)"),
        );
      }
      const std = cfgs.find((c) => str(get(c, "schedule")) === "standard" && (!str(get(c, "method")) || str(get(c, "method")) === a.delivery_method));
      const estMin = num(get(std, "estimate.min"));
      const estMax = num(get(std, "estimate.max"));
      const standardEstimate = estMin !== undefined && estMax !== undefined && estMax > 0 ? `${estMin}-${estMax}` : undefined;

      // Payment methods first (as the web checkout does), then price with the chosen one.
      const pm = await checkoutPaymentMethods(ref, a.delivery_method, basket.lines, menu);
      let chosen: CheckoutPaymentMethod | undefined;
      if (a.payment_method) {
        chosen = pm.methods.find((m) => m.selectable_id === a.payment_method);
        if (!chosen) throw new Error(`payment_method ${a.payment_method} is not offered here: ${pm.methods.map((m) => `${m.selectable_id} (${m.label})`).join(", ") || pm.error || "none"}`);
      } else {
        chosen = pm.methods.find((m) => m.is_selected) ?? pm.methods.find((m) => m.is_default);
      }

      const menuItems = basket.lines.map((l) => toMenuItemLine(l, menu));
      // [OBSERVED LIVE + BUNDLE builder 86262] plan shape sent by the web client.
      const timeSlot = slot ? { time_slot_start: slot.start, time_slot_end: slot.end } : undefined;
      const plan: Record<string, unknown> = {
        courier_tip: a.tip_minor,
        delivery_method: a.delivery_method,
        delivery_config: { method: a.delivery_method, schedule: slot ? "time_slot" : "standard", time_slot: timeSlot ?? null },
        payment_methods: chosen ? [planPaymentElement(chosen)] : [],
        menu_items: menuItems,
        ...(timeSlot ? { time_slot_order: timeSlot } : {}),
        selected_offer_ids: a.selected_offer_ids ?? [],
        use_cash: chosen?.type === "cash",
        use_credits_and_tokens: a.use_credits,
        use_loyalty_points_amount: 0,
        venue: { id: ref.id, country: ref.country, currency: ref.currency, self_delivery: ref.selfDelivery, preorder_config: null },
      };
      if (coords) plan.delivery = { delivery_coordinates: { longitude: coords.lon, latitude: coords.lat }, delivery_info_id: a.address_id };

      const resp = await client.checkoutPage(plan);
      const currency = ref.currency;
      const checkoutId = str(get(resp, "id"));
      const validation = get(resp, "purchase_validation");
      // [OBSERVED] payable_amount == purchase_validation.end_amount
      const payable = num(get(resp, "payable_amount")) ?? num(get(validation, "end_amount"));
      const disabled = get(resp, "purchasing_disabled");
      const tel = get(resp, "telemetry");


      return compact({
        checkout_id: checkoutId,
        venue: ref.name,
        delivery_method: a.delivery_method,
        address_id: a.address_id,
        delivery_time: slot ? `scheduled: ${slot.day} ${slot.formatted}` : `standard (as soon as possible${standardEstimate ? `, ~${standardEstimate} min` : ""})`,
        slot: slot ? { start: slot.start, end: slot.end } : undefined,
        ...priced("payable_total", payable, currency),
        payment_method: chosen ? compact({ payment_method: chosen.selectable_id, label: chosen.label }) : undefined,
        // Fees from `telemetry` (separate lines). NB purchase_validation.delivery_price combines delivery + service
        // (+ small-order) fees, so it is not shown here to avoid double counting.
        breakdown: compact({
          ...priced("items_estimate", menuItems.reduce((s, m) => s + (num(m.end_amount) ?? 0), 0), currency),
          ...priced("delivery_fee", get(tel, "delivery_price"), currency),
          ...priced("service_fee", get(tel, "service_fee"), currency),
          ...priced("small_order_fee", get(tel, "small_order_fee"), currency),
          ...priced("tip", a.tip_minor || undefined, currency),
          ...priced("credits", get(validation, "credits_amount"), currency),
          ...priced("bag_fee", get(validation, "bag_fee"), currency),
          discounts: prune(get(validation, "discounts"), 3),
          surcharges: prune(get(validation, "surcharges"), 3),
          free_wolt_plus_delivery: get(tel, "is_free_wolt_plus_delivery") === true ? true : undefined,
        }),
        rows: arr(get(resp, "checkout_rows"))
          .map((r) =>
            compact({
              label: str(get(r, "label")),
              amount: amountOf(get(r, "amount"), currency),
              original_amount: amountOf(get(r, "original_amount"), currency),
              description: clip(str(get(r, "description")), 160),
              free: get(r, "display_as_free") === true ? true : undefined,
            }),
          )
          .filter((r) => r.label || r.amount),
        purchasing_disabled: prune(disabled, 3),
        can_checkout: bool(get(resp, "call_to_action.enabled")),
        age_verification_required: bool(get(resp, "is_age_verification_required")),
        delivery_options: arr(get(resp, "delivery_configs"))
          .filter((c) => !str(get(c, "method")) || str(get(c, "method")) === a.delivery_method)
          .map((c) => compact({ schedule: str(get(c, "schedule")), label: str(get(c, "label")), estimate: str(get(c, "estimate.label")) || undefined, price: amountOf(get(c, "price"), currency) })),
        offered_slots: !slot && slots.length ? slots.slice(0, 6).map((s) => `${s.day} ${s.formatted}`) : undefined,
        tip_options: arr(get(resp, "tip_config.tip_options")).map((t) => compact({ amount_minor: num(get(t, "amount")), label: str(get(t, "amount_label")), popular: get(t, "is_popular") === true ? true : undefined })),
        offers: compact({
          selectable: arr(get(resp, "offers.selectable")).map((o) => compact({ id: str(get(o, "id")), label: str(get(o, "label")) ?? str(get(o, "title")), selected: bool(get(o, "selected")) })),
          applied: prune(get(resp, "offers.applied"), 3),
        }),
        payment_methods: pm.methods.map((m) =>
          compact({ payment_method: m.selectable_id, type: m.type, label: m.label, enabled: m.is_enabled, selected: m.is_selected, default: m.is_default }),
        ),
        payment_methods_error: pm.error,
        payment_methods_raw: pm.raw,
        ...basketSummary(basket.lines, menu, currency),
        toasts: prune(get(resp, "toasts"), 3),
        raw: !checkoutId ? prune(resp, 4) : undefined,
      });
    }),
  );

  // ------------------------------------------------------------------ orders (authenticated)

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "The user's active and past orders, newest first (requires login): purchase_id, venue, status, total, items. " +
        "Use get_order for details/live tracking and reorder to rebuild a basket from one.",
      inputSchema: { page_token: z.string().optional().describe("next_page_token from a previous call"), limit: z.number().int().min(1).max(50).default(10) },
      annotations: READ_ONLY,
    },
    wrapAuth("list_orders", async ({ page_token, limit }) => {
      const page = await client.ordersPage(page_token);
      const orders = get(page, "orders");
      if (!Array.isArray(orders)) return { raw: prune(page, 4) };
      return compact({
        orders: orders.slice(0, limit).map((o) =>
          compact({
            purchase_id: str(get(o, "purchase_id")),
            venue: str(get(o, "venue.name")),
            venue_slug: str(get(o, "venue.slug")),
            status: str(get(o, "status.value")) ?? str(get(o, "status")),
            total: str(get(o, "total")),
            time: str(get(o, "timestamp")),
            items: clip(
              arr(get(o, "items"))
                .map((i) => `${num(get(i, "count")) ?? 1}x ${str(get(i, "name")) ?? "?"}`)
                .join(", "),
              600,
            ),
            group_order: str(get(o, "group_order_id")),
          }),
        ),
        shown: Math.min(limit, orders.length),
        more: orders.length > limit ? `${orders.length - limit} more on this page; raise limit` : undefined,
        next_page_token: str(get(page, "next_page_token")),
      });
    }),
  );

  const TERMINAL = /deliver|reject|cancel|refund|complet/i;

  /** [OBSERVED] order_details object -> compact view (flat prices). */
  function orderDetailView(d: unknown): Obj {
    const currency = str(get(d, "currency")) ?? str(get(d, "venue_currency"));
    return compact({
      purchase_id: oid(get(d, "order_id")) ?? oid(get(d, "purchase_id")),
      order_number: str(get(d, "order_number")),
      status: str(get(d, "status")),
      venue: str(get(d, "venue_name")),
      venue_phone: str(get(d, "venue_phone")),
      delivery_method: str(get(d, "delivery_method")),
      payment_time: date(get(d, "payment_time")),
      delivery_eta: date(get(d, "delivery_eta")),
      latest_arrival: date(get(d, "latest_arrival_time")),
      delivery_time: date(get(d, "delivery_time")),
      pre_estimate_min: str(get(d, "client_pre_estimate")),
      items: arr(get(d, "items")).map((i) =>
        compact({
          item_id: str(get(i, "id")),
          name: str(get(i, "name")),
          count: num(get(i, "count")),
          weight_g: num(get(i, "weighted_item_info.purchased_weight_in_grams")),
          options: arr(get(i, "options")).map((o) => `${str(get(o, "name")) ?? ""}: ${arr(get(o, "values")).map((v) => str(get(v, "name")) ?? str(v) ?? "").join(", ")}`),
          ...priced("total", get(i, "end_amount"), currency),
        }),
      ),
      changes: arr(get(d, "item_change_log")).length ? prune(get(d, "item_change_log"), 3) : undefined,
      ...priced("items_total", get(d, "items_price"), currency),
      ...priced("delivery_fee", get(d, "delivery_price"), currency),
      ...priced("service_fee", get(d, "service_fee"), currency),
      ...priced("tip", get(d, "tip"), currency),
      ...priced("total", get(d, "total_price"), currency),
      payment: str(get(d, "payment_name")),
    });
  }

  async function fetchOrderDetail(purchaseId: string): Promise<unknown> {
    const resp = await client.orderDetails(purchaseId);
    // Doc: "/purchase/{id} -> the same detail object" (as in by_ids' order_details[]); accept either.
    const inList = arr(get(resp, "order_details"))[0];
    return inList ?? get(resp, "results") ?? resp;
  }

  /**
   * [OBSERVED LIVE, active order] /v2/order_details/purchase_tracking/{id}:
   * {drivers:[{delivering_your_order, delivery_eta:{$date}, heading, location:[lon,lat], tracking_id, vehicle}], expires_in_seconds, order_details}
   */
  function courierView(t: unknown): Obj | undefined {
    const d = arr(get(t, "drivers"))[0];
    if (!isObj(d)) return undefined;
    const loc = arr(d.location);
    return compact({
      vehicle: str(d.vehicle),
      on_the_way: bool(d.delivering_your_order),
      eta: date(d.delivery_eta),
      location: num(loc[0]) !== undefined && num(loc[1]) !== undefined ? { lon: num(loc[0]), lat: num(loc[1]) } : undefined,
      heading: num(d.heading),
    });
  }

  server.registerTool(
    "get_order",
    {
      title: "Order details and live tracking",
      description:
        "One order by purchase_id (requires login): status, ETA, latest arrival, items, fees, total; for an active order also the courier " +
        "(vehicle, on the way, ETA, position). Poll an active order at most every 30 s.",
      inputSchema: { purchase_id: z.string().min(1) },
      annotations: READ_ONLY,
    },
    wrapAuth("get_order", async ({ purchase_id }) => {
      const d = await fetchOrderDetail(purchase_id);
      const view = orderDetailView(d);
      if (Object.keys(view).length < 3) return { raw: prune(d, 5, 30) };
      const status = str(view.status) ?? "";
      if (TERMINAL.test(status)) return { ...view, active: false };
      const t = await client.purchaseTracking(purchase_id).catch((e: unknown) => ({ error: (e as Error).message }));
      const od = get(t, "order_details");
      return compact({
        ...view,
        active: true,
        status: str(get(od, "status")) ?? status,
        delivery_eta: date(get(od, "delivery_eta")) ?? view.delivery_eta,
        latest_arrival: date(get(od, "latest_arrival_time")) ?? view.latest_arrival,
        courier: courierView(t),
        tracking_error: str(get(t, "error")),
        poll_after_s: Math.max(30, num(get(t, "expires_in_seconds")) ?? 30),
      });
    }),
  );
}
