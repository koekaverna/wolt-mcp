/** Caching + cross-endpoint helpers shared by the tools. */
import type { BasketLine } from "./basket.js";
import type { WoltClient } from "./client.js";
import type { Config } from "./config.js";
import { arr, get, isObj, mergeItems, num, parseMenu, str, type Menu, type MenuItem } from "./format.js";
import { PrefStore, type DefaultAddress, type Preferences } from "./prefs.js";
import type { Favourite } from "./shopping.js";

/** Approximate retained size of a cached value: its JSON length (characters). */
export function jsonSize(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * TTL cache bounded by entry count AND by approximate size (JSON length of the resolved values), oldest evicted
 * first. A value larger than the whole budget is returned but not kept. In HTTP mode one Catalog is shared by all
 * users, so the size bound is what keeps it inside the container's memory limit.
 */
export class TtlCache<V> {
  private readonly map = new Map<string, { at: number; value: Promise<V>; bytes: number }>();
  private total = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 30,
    private readonly maxBytes = Number.POSITIVE_INFINITY,
    private readonly sizeOf: (v: V) => number = jsonSize,
  ) {}

  get size(): { entries: number; bytes: number } {
    return { entries: this.map.size, bytes: this.total };
  }

  get(key: string, load: () => Promise<V>, ttlMs = this.ttlMs): Promise<V> {
    const hit = this.map.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    if (hit) this.remove(key);
    const value = load();
    const entry = { at: Date.now(), value, bytes: 0 };
    this.map.set(key, entry);
    value.then(
      (v) => {
        if (this.map.get(key) !== entry) return;
        if (Number.isFinite(this.maxBytes)) {
          entry.bytes = this.sizeOf(v);
          this.total += entry.bytes;
          if (entry.bytes > this.maxBytes) this.remove(key);
          this.evict();
        }
      },
      () => {
        if (this.map.get(key) === entry) this.remove(key);
      },
    );
    this.evict();
    return value;
  }

  delete(key: string): void {
    this.remove(key);
  }

  private remove(key: string): void {
    const e = this.map.get(key);
    if (!e) return;
    this.total -= e.bytes;
    this.map.delete(key);
  }

  private evict(): void {
    while (this.map.size > this.maxEntries || (this.total > this.maxBytes && this.map.size > 0)) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
  }
}

export interface VenueRef {
  id: string;
  slug: string;
  name: string;
  currency: string;
  /** ISO alpha-3, e.g. "FIN" */
  country?: string;
  selfDelivery: boolean;
  /** static venue.substitutions_enabled: purchase items then carry substitution_settings */
  substitutionsEnabled: boolean;
}

/** A payment method selectable at checkout (from the payment-service UI tree). */
export interface CheckoutPaymentMethod {
  /** element.method.id for saved cards, element.method.type for wallets */
  selectable_id: string;
  type: string;
  /** real method id (saved cards only) */
  method_id?: string;
  label?: string;
  is_enabled?: boolean;
  is_selected?: boolean;
  is_default?: boolean;
  /** element title, e.g. "Card", "Revolut Pay" */
  title?: string;
  /** the tree element's raw `method` object (type, id, masked_number, card_bin, scheme, balance, ...) */
  method?: Record<string, unknown>;
}

/**
 * purchase_plan.payment_methods[] element for the selected method [BUNDLE builder 86262]:
 * {id, type, title, number (masked), card_bin, card_scheme, budget_left}; undefined keys are dropped by JSON.
 */
export function planPaymentElement(m: CheckoutPaymentMethod): Record<string, unknown> {
  const md = m.method ?? {};
  return {
    id: md.id ?? undefined,
    type: m.type,
    title: m.title,
    number: md.masked_number ?? undefined,
    card_bin: md.card_bin ?? undefined,
    card_scheme: md.scheme ?? undefined,
    budget_left: get(md, "balance.value") ?? undefined,
  };
}

/** A chosen scheduled-delivery slot (from the dynamic venue tso_schedule). */
export interface DeliverySlot {
  day: string;
  start: string;
  end: string;
  formatted: string;
}


/**
 * [OBSERVED] payment-service /v1/payment-methods/checkout response: a UI tree whose leaves of interest are
 * elements with `method: {type, id?, masked_number?, scheme?, expiry?}` plus `is_enabled/is_selected/is_default`.
 * Walks the tree generically (does not depend on container key names).
 */
export function parsePaymentTree(resp: unknown): CheckoutPaymentMethod[] {
  const out: CheckoutPaymentMethod[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 12 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const x of node) visit(x, depth + 1);
      return;
    }
    const o = node as Record<string, unknown>;
    const m = o.method;
    const type = str(get(m, "type"));
    if (isObj(m) && type) {
      const methodId = str(m.id);
      const selectable = methodId ?? type;
      if (!seen.has(selectable)) {
        seen.add(selectable);
        const masked = str(m.masked_number);
        const label =
          [str(m.scheme), masked, str(m.expiry) ? `exp ${str(m.expiry)}` : undefined].filter(Boolean).join(" ") ||
          str(o.title) ||
          str(o.label) ||
          str(o.name) ||
          type;
        out.push({
          title: str(o.title),
          method: m,
          selectable_id: selectable,
          type,
          method_id: methodId,
          label,
          is_enabled: typeof o.is_enabled === "boolean" ? o.is_enabled : undefined,
          is_selected: typeof o.is_selected === "boolean" ? o.is_selected : undefined,
          is_default: typeof o.is_default === "boolean" ? o.is_default : undefined,
        });
      }
      return;
    }
    for (const v of Object.values(o)) visit(v, depth + 1);
  };
  visit(resp, 0);
  return out;
}

/** Method types the web client advertises in available_methods (observed request body). */
export const AVAILABLE_PAYMENT_METHODS = [
  "applepay", "card", "cash", "cibus", "edenred", "epassi", "flexi_benefit", "invoice", "klarna", "mobilepay",
  "pay_on_delivery", "paypal", "paypay", "paypay_raw", "pluxee", "rakutenpay", "smartum", "swish", "updejeuner",
  "vipps", "googlepay", "gift_card", "meal_benefit", "revolutpay",
];

/**
 * Anonymous catalogue caches (venue pages, menus, search results). They hold no user data, so in HTTP mode one
 * instance is shared by all users.
 */
const MB = 1024 * 1024;

export class Catalog {
  // Size caps in JSON characters (~bytes); together ~48 MB of JSON, roughly 2-3x that on the heap - inside the
  // container's 256 MB with room for requests. Entry caps as before.
  readonly staticCache = new TtlCache<unknown>(10 * 60_000, 30, 4 * MB);
  readonly menuCache = new TtlCache<{ raw: unknown; menu: Menu }>(5 * 60_000, 30, 24 * MB);
  readonly listCache = new TtlCache<unknown>(5 * 60_000, 6, 8 * MB);
  readonly categoryCache = new TtlCache<{ items: MenuItem[]; listed: number }>(5 * 60_000, 100, 8 * MB);
  readonly searchCache = new TtlCache<MenuItem[]>(3 * 60_000, 80, 4 * MB);
}

const NO_LOCATION =
  "No location: pass lat and lon, log in so a saved Wolt address can be used, choose a default address with update_preferences(default_address_id), or set WOLT_LAT / WOLT_LON.";

/** A saved Wolt address (one entry of /v2/delivery/info results) as a default address; undefined without coordinates. */
export function savedAddress(raw: unknown): DefaultAddress | undefined {
  const id = str(get(raw, "id"));
  const c = arr(get(raw, "location.user_coordinates.coordinates"));
  const g = arr(get(raw, "location.google_place_coordinates.coordinates"));
  const lon = num(c[0]) ?? num(g[0]);
  const lat = num(c[1]) ?? num(g[1]);
  if (!id || lat === undefined || lon === undefined) return undefined;
  const label = str(get(raw, "alias")) ?? str(get(raw, "label_type"));
  const address = str(get(raw, "location.address"));
  return { id, ...(label ? { label } : {}), ...(address ? { address } : {}), lat, lon };
}

/** Per-user preferences store: a JSON file in stdio mode, a database row in HTTP mode. */
export interface PrefsLike {
  get(): Preferences;
  favouritesFor(venueSlug: string): Favourite[];
  update(fn: (p: Preferences) => void): Preferences;
}

export type WrittenBaskets = Map<string, { basketId?: string; lines: BasketLine[]; at: number }>;

/**
 * Everything a tool call needs. In stdio mode there is one instance; in HTTP mode one is built per request
 * from the shared Catalog plus the calling user's client (their Wolt session), preferences and basket memory.
 */
export class WoltService {
  readonly catalog: Catalog;
  readonly prefs: PrefsLike;
  /** Baskets this user recently wrote (guards against a stale "no basket" answer from the CDN). */
  readonly writtenBaskets: WrittenBaskets;

  constructor(
    readonly client: WoltClient,
    readonly cfg: Config,
    opts: { catalog?: Catalog; prefs?: PrefsLike; writtenBaskets?: WrittenBaskets } = {},
  ) {
    this.catalog = opts.catalog ?? new Catalog();
    this.prefs = opts.prefs ?? new PrefStore(cfg.stateDir);
    this.writtenBaskets = opts.writtenBaskets ?? new Map();
  }

  /** Explicit lat/lon, else the default address from preferences, else WOLT_LAT / WOLT_LON. */
  location(lat?: number, lon?: number): { lat: number; lon: number } {
    if (lat !== undefined && lon !== undefined) return { lat, lon };
    const d = this.prefs.get().default_address;
    const la = lat ?? d?.lat ?? this.cfg.defaultLat;
    const lo = lon ?? d?.lon ?? this.cfg.defaultLon;
    if (la === undefined || lo === undefined) {
      throw new Error(NO_LOCATION);
    }
    return { lat: la, lon: lo };
  }

  /**
   * Like location(), but when nothing is configured and the user is logged in, falls back to their saved Wolt
   * addresses: the first one with coordinates becomes the default address (so later calls skip this lookup).
   */
  async locate(lat?: number, lon?: number): Promise<{ lat: number; lon: number }> {
    try {
      return this.location(lat, lon);
    } catch (e) {
      if (!(await this.client.isLoggedIn())) throw e;
      const list = arr(get(await this.client.deliveryInfo(), "results"));
      const found = list.map(savedAddress).find((a) => a !== undefined);
      if (!found) throw new Error(`${NO_LOCATION} (No saved Wolt address has coordinates.)`);
      this.prefs.update((p) => {
        p.default_address = found;
      });
      return { lat: lat ?? found.lat, lon: lon ?? found.lon };
    }
  }

  venueStatic(slug: string): Promise<unknown> {
    return this.catalog.staticCache.get(slug, () => this.client.venueStatic(slug));
  }

  async venueRef(slug: string): Promise<VenueRef> {
    const st = await this.venueStatic(slug);
    const v = get(st, "venue");
    const id = str(get(v, "id")) ?? str(get(st, "venue_raw.id"));
    if (!id) throw new Error(`Could not find venue id for slug "${slug}" in the static venue page (keys: ${isObj(st) ? Object.keys(st).join(",") : typeof st}).`);
    return {
      id,
      slug: str(get(v, "slug")) ?? slug,
      name: str(get(v, "name")) ?? slug,
      currency: str(get(v, "currency")) ?? str(get(st, "venue_raw.currency")) ?? "EUR",
      country: str(get(v, "country")) ?? str(get(st, "venue_raw.country")),
      selfDelivery: get(v, "self_delivery") === true,
      substitutionsEnabled: get(v, "substitutions_enabled") === true,
    };
  }

  menu(slug: string): Promise<{ raw: unknown; menu: Menu }> {
    return this.catalog.menuCache.get(slug, async () => {
      const raw = await this.client.assortment(slug);
      return { raw, menu: parseMenu(raw) };
    });
  }

  venueList(lat: number, lon: number): Promise<unknown> {
    const key = `r:${lat.toFixed(3)},${lon.toFixed(3)}`;
    return this.catalog.listCache.get(key, () => this.client.venueListPage(lat, lon));
  }

  /** Retail page: groceries, pharmacies, florists, ... (venue.product_line). */
  retailList(lat: number, lon: number): Promise<unknown> {
    const key = `s:${lat.toFixed(3)},${lon.toFixed(3)}`;
    return this.catalog.listCache.get(key, () => this.client.retailListPage(lat, lon));
  }

  /**
   * Items of one leaf category of a partial assortment, following page tokens (max `maxPages`).
   * Parsed items are merged into the cached menu so get_item_options / baskets can find them.
   */
  categoryItems(slug: string, categorySlug: string, maxPages = 5): Promise<{ items: MenuItem[]; listed: number }> {
    return this.catalog.categoryCache.get(`${slug}|${categorySlug}`, async () => {
      const { menu } = await this.menu(slug);
      const items: MenuItem[] = [];
      let listed = 0;
      let token: string | undefined;
      for (let page = 0; page < maxPages; page++) {
        const resp = await this.client.assortmentCategory(slug, categorySlug, token);
        const cid = str(get(resp, "category.id"));
        const own = arr(get(resp, "categories")).find((c) => str(get(c, "id")) === cid);
        listed += arr(get(own, "item_ids")).length;
        items.push(...mergeItems(menu, resp));
        token = str(get(resp, "metadata.next_page_token"));
        if (!token) break;
      }
      return { items, listed };
    });
  }

  /** In-venue item search (server-side). Results are merged into the cached menu. */
  searchItems(slug: string, q: string): Promise<MenuItem[]> {
    return this.catalog.searchCache.get(`${slug}|${q.trim().toLowerCase()}`, async () => {
      const { menu } = await this.menu(slug);
      const resp = await this.client.venueItemSearch(slug, q);
      return mergeItems(menu, resp);
    });
  }

  /** Make sure items are in the cached menu (partial assortments): fetch missing ones by id. */
  async ensureItems(slug: string, ids: string[]): Promise<Menu> {
    const { menu } = await this.menu(slug);
    const missing = [...new Set(ids)].filter((id) => !menu.items.has(id));
    if (missing.length) mergeItems(menu, await this.client.assortmentItems(slug, missing));
    return menu;
  }

  /** [OBSERVED] GET /v2/delivery/info -> { results: [...] }. Returns undefined for any other shape. */
  static addressList(resp: unknown): unknown[] | undefined {
    const v = get(resp, "results");
    return Array.isArray(v) ? v : undefined;
  }

  /** [OBSERVED] Address id is a plain 24-hex string. */
  static addressId(a: unknown): string | undefined {
    return str(get(a, "id"));
  }

  /**
   * [OBSERVED] GeoJSON points [lon, lat]. The web checkout uses `user_coordinates`;
   * `google_place_coordinates` is the fallback.
   */
  static addressCoords(a: unknown): { lat: number; lon: number } | undefined {
    for (const k of ["location.user_coordinates.coordinates", "location.google_place_coordinates.coordinates"]) {
      const c = arr(get(a, k));
      const lon = num(c[0]);
      const lat = num(c[1]);
      if (lat !== undefined && lon !== undefined) return { lat, lon };
    }
    return undefined;
  }
}
