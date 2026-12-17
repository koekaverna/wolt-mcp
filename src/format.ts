/** Tolerant accessors and compact formatters. Nothing here throws on unexpected shapes. */

export type Json = unknown;
export type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** get(obj, "a.b.0.c") */
export function get(v: unknown, path: string): unknown {
  let cur: unknown = v;
  for (const key of path.split(".")) {
    if (Array.isArray(cur)) cur = cur[Number(key)];
    else if (isObj(cur)) cur = cur[key];
    else return undefined;
  }
  return cur;
}

export function str(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

export function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

export function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

/** Mongo-ish ids come as "abc" or {"$oid":"abc"}. */
export function oid(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (isObj(v) && typeof v.$oid === "string") return v.$oid;
  return undefined;
}

/** {"$date": ms} or ISO string -> ISO string */
export function date(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  let ms = isObj(v) ? num(v.$date) : num(v);
  // [OBSERVED] some timestamps (e.g. baskets page timestamp_updated) are epoch SECONDS
  if (ms !== undefined && ms > 0 && ms < 1e11) ms *= 1000;
  return ms !== undefined ? new Date(ms).toISOString() : undefined;
}

const digitsCache = new Map<string, number>();
export function currencyDigits(currency: string): number {
  const c = currency.toUpperCase();
  let d = digitsCache.get(c);
  if (d === undefined) {
    try {
      d = new Intl.NumberFormat("en", { style: "currency", currency: c }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
      d = 2;
    }
    digitsCache.set(c, d);
  }
  return d;
}

/** 1690, "EUR" -> "16.90 EUR" */
export function moneyText(minor: number | undefined, currency: string | undefined): string | undefined {
  if (minor === undefined) return undefined;
  const cur = currency ?? "";
  const d = cur ? currencyDigits(cur) : 2;
  return `${(minor / 10 ** d).toFixed(d)}${cur ? ` ${cur}` : ""}`;
}

/** { display: "16.90 EUR", minor: 1690 } or undefined */
export function money(minor: unknown, currency: string | undefined): { display: string; minor: number } | undefined {
  const m = num(minor);
  if (m === undefined) return undefined;
  return { display: moneyText(m, currency) ?? String(m), minor: m };
}

export function clip(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Remove undefined/null/empty values so outputs stay compact. */
export function compact<T extends Obj>(o: T): Partial<T> {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (isObj(v) && Object.keys(v).length === 0) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

const NOISE_KEYS = /(blurhash|telemetry|track_id|tracking_id|image|images|icon|style|color|colour|_url_template|animation|lottie|analytics)$/i;

/**
 * Generic size-limited pruning for responses whose shape we don't know (authenticated endpoints).
 * Drops nulls, empties and decorative keys; caps depth, array length and string length.
 */
export function prune(v: unknown, depth = 6, maxArray = 25): unknown {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "string") return v.length > 400 ? `${v.slice(0, 400)}…` : v;
  if (typeof v !== "object") return v;
  if (depth <= 0) return Array.isArray(v) ? `[${v.length} items]` : "{…}";
  if (Array.isArray(v)) {
    const items = v.slice(0, maxArray).map((x) => prune(x, depth - 1, maxArray)).filter((x) => x !== undefined);
    if (v.length > maxArray) items.push(`… ${v.length - maxArray} more`);
    return items.length ? items : undefined;
  }
  const out: Obj = {};
  for (const [k, val] of Object.entries(v)) {
    if (NOISE_KEYS.test(k)) continue;
    const p = prune(val, depth - 1, maxArray);
    if (p === undefined) continue;
    if (Array.isArray(p) && p.length === 0) continue;
    if (isObj(p) && Object.keys(p).length === 0) continue;
    out[k] = p;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------- venues

/**
 * Compact venue summary from a page item (sections[].items[] with `venue`, 5.1 / 5.2).
 * [OBSERVED] `online`/`delivers` are both false for venues that are merely closed right now; the item's
 * `overlay` ("Closed") and `overlay_v2` ({primary_text:"Schedule order", secondary_text:"Opens tomorrow 5:15 PM",
 * telemetry_status:"scheduled_order__tomorrow"}) describe when it opens and whether it can be pre-ordered.
 */
export function venueSummary(item: unknown): Obj | undefined {
  const v = isObj(item) && isObj(item.venue) ? item.venue : item;
  if (!isObj(v)) return undefined;
  const currency = str(v.currency);
  const sortables = arr(get(item, "sorting.sortables"));
  const deliveryPrice = num(get(sortables.find((s) => get(s, "id") === "delivery-price"), "value"));
  const openNow = bool(v.online);
  const overlay2 = get(item, "overlay_v2");
  const telemetry = str(get(overlay2, "telemetry_status")) ?? "";
  const primary = str(get(overlay2, "primary_text"));
  return compact({
    slug: str(v.slug),
    id: str(v.id),
    name: str(v.name),
    kind: str(v.product_line),
    open_now: openNow,
    // when open: does it deliver to this location right now; when closed the API reports false regardless
    delivers_now: openNow ? bool(v.delivers) : undefined,
    status: openNow === false ? (str(get(item, "overlay")) ?? "Closed") : undefined,
    opens: openNow === false ? str(get(overlay2, "secondary_text")) : undefined,
    can_schedule: openNow === false ? telemetry.startsWith("scheduled_order") || /schedule/i.test(primary ?? "") || undefined : undefined,
    estimate_min: str(v.estimate_range),
    rating: num(get(v, "rating.score")),
    rating_count: num(get(v, "rating.volume")) || undefined,
    price_range: num(v.price_range),
    delivery_price: deliveryPrice !== undefined ? moneyText(deliveryPrice, currency) : undefined,
    delivery_price_minor: deliveryPrice,
    tags: arr(v.tags).filter((t): t is string => typeof t === "string").slice(0, 5),
    address: str(v.address),
    description: clip(str(v.short_description), 100),
  });
}

/** Collect venue entries from any page envelope (sections[].items[].venue). */
export function venuesFromPage(page: unknown): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const section of arr(get(page, "sections"))) {
    for (const it of arr(get(section, "items"))) {
      if (!isObj(it) || !isObj(it.venue)) continue;
      const id = str(it.venue.id) ?? str(it.venue.slug) ?? String(out.length);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(it);
    }
  }
  return out;
}

// ---------------------------------------------------------------- menu (assortment)

export interface MenuOptionValue {
  id: string;
  name: string;
  price: number;
  min?: number;
  max?: number;
}
export interface MenuOptionGroup {
  /** option_id: the id used in basket/checkout payloads */
  id: string;
  /** id of the item-level option reference; [OBSERVED LIVE] basket GET can report this instead of option_id */
  ref_id?: string;
  name: string;
  type?: string;
  min: number;
  max?: number;
  max_single_selections?: number;
  free_selections?: number;
  default_value?: string;
  prerequisite_values: string[];
  values: MenuOptionValue[];
}
export interface MenuItem {
  id: string;
  name: string;
  description?: string;
  /** minor units; for sold-by-weight items this is the price PER KG (see weight) */
  price: number;
  available: boolean;
  disabled_reason?: string;
  category_ids: string[];
  option_groups: MenuOptionGroup[];
  alcohol_permille: number;
  restrictions: unknown[];
  min_qty?: number;
  max_qty?: number;
  /** pack size text, e.g. "12 pcs", "500 g" */
  unit_info?: string;
  /** comparison price: `price` minor units per `base` `unit` (kilogram | litre | piece) */
  unit_price?: { price: number; unit: string; base: number };
  /** sell_by_weight_config: the item is sold in steps of grams_per_step at price_per_kg */
  weight?: { grams_per_step: number; price_per_kg: number; input_type?: string };
  raw: Obj;
}
export interface MenuCategory {
  id: string;
  name: string;
  slug?: string;
  item_ids: string[];
  parent_id?: string;
  subcategory_ids: string[];
}
export interface Menu {
  categories: MenuCategory[];
  items: Map<string, MenuItem>;
  /** [OBSERVED] loading_strategy "partial": items are not in the assortment; fetch per subcategory or search */
  partial: boolean;
}

function collectCategories(list: unknown[], out: MenuCategory[], parentId?: string): string[] {
  const ids: string[] = [];
  for (const c of list) {
    if (!isObj(c)) continue;
    const id = str(c.id);
    if (!id) continue;
    const cat: MenuCategory = {
      id,
      name: str(c.name) ?? id,
      slug: str(c.slug),
      item_ids: arr(c.item_ids).filter((x): x is string => typeof x === "string"),
      parent_id: parentId,
      subcategory_ids: [],
    };
    out.push(cat);
    ids.push(id);
    cat.subcategory_ids = collectCategories(arr(c.subcategories), out, id);
  }
  return ids;
}

function parseOptionDefs(resp: unknown): Map<string, Obj> {
  const optionDefs = new Map<string, Obj>();
  for (const o of arr(get(resp, "options"))) {
    if (isObj(o) && typeof o.id === "string") optionDefs.set(o.id, o);
  }
  return optionDefs;
}

const UNIT_ABBR: Record<string, string> = { kilogram: "kg", litre: "l", liter: "l", piece: "pc", gram: "g", millilitre: "ml" };

/** Parse one assortment item object (same shape in assortment, category, search and items responses). */
export function parseItem(it: Obj, optionDefs: Map<string, Obj>, categoryIds: string[] = []): MenuItem | undefined {
  if (typeof it.id !== "string") return undefined;
  const groups: MenuOptionGroup[] = [];
  for (const ref of arr(it.options)) {
    if (!isObj(ref)) continue;
    const optionId = str(ref.option_id) ?? str(ref.id);
    if (!optionId) continue;
    const def = optionDefs.get(optionId) ?? {};
    const range = get(ref, "multi_choice_config.total_range");
    groups.push({
      id: optionId,
      ref_id: str(ref.id),
      name: str(ref.name) ?? str(def.name) ?? optionId,
      type: str(def.type),
      min: num(get(range, "min")) ?? 0,
      max: num(get(range, "max")),
      max_single_selections: num(get(ref, "multi_choice_config.max_single_selections")),
      free_selections: num(get(ref, "multi_choice_config.free_selections")),
      default_value: str(def.default_value),
      prerequisite_values: arr(ref.prerequisite_values).map((p) => (typeof p === "string" ? p : str(get(p, "id")) ?? str(get(p, "value_id")))).filter((x): x is string => !!x),
      values: arr(def.values)
        .filter(isObj)
        .map((val) => ({
          id: str(val.id) ?? "",
          name: str(val.name) ?? "",
          price: num(val.price) ?? 0,
          min: num(get(val, "multi_choice_config.total_range.min")),
          max: num(get(val, "multi_choice_config.total_range.max")),
        }))
        .filter((val) => val.id !== ""),
    });
  }
  const disabled = it.disabled_info;
  const up = it.unit_price;
  const upPrice = num(get(up, "price"));
  const sbw = it.sell_by_weight_config;
  const gps = num(get(sbw, "grams_per_step"));
  const ppk = num(get(sbw, "price_per_kg")) ?? num(it.price);
  return {
    id: it.id,
    name: str(it.name) ?? it.id,
    description: str(it.description),
    price: num(it.price) ?? 0,
    available: disabled === null || disabled === undefined,
    disabled_reason: isObj(disabled) ? (str(disabled.disabled_reason) ?? str(disabled.reason) ?? "unavailable") : undefined,
    category_ids: categoryIds,
    option_groups: groups,
    alcohol_permille: num(it.alcohol_permille) ?? 0,
    restrictions: arr(it.restrictions),
    min_qty: num(it.min_quantity_per_purchase),
    max_qty: num(it.max_quantity_per_purchase),
    unit_info: str(it.unit_info),
    unit_price: upPrice !== undefined ? { price: upPrice, unit: str(get(up, "unit")) ?? "unit", base: num(get(up, "base")) ?? 1 } : undefined,
    weight: isObj(sbw) && gps !== undefined && ppk !== undefined ? { grams_per_step: gps, price_per_kg: ppk, input_type: str(sbw.input_type) } : undefined,
    raw: it,
  };
}

/**
 * Add the items of any assortment-shaped response (assortment, category page, item search, items by id)
 * to `menu`. Category membership comes from the response's own `categories[{id,item_ids}]`.
 * Returns the parsed items in response order.
 */
export function mergeItems(menu: Menu, resp: unknown): MenuItem[] {
  const optionDefs = parseOptionDefs(resp);
  const catsByItem = new Map<string, string[]>();
  for (const c of arr(get(resp, "categories"))) {
    const cid = str(get(c, "id"));
    if (!cid) continue;
    for (const iid of arr(get(c, "item_ids"))) {
      if (typeof iid !== "string") continue;
      const l = catsByItem.get(iid) ?? [];
      if (!l.includes(cid)) l.push(cid);
      catsByItem.set(iid, l);
    }
  }
  const out: MenuItem[] = [];
  for (const it of arr(get(resp, "items"))) {
    if (!isObj(it)) continue;
    const id = str(it.id);
    if (!id) continue;
    const known = menu.items.get(id);
    const cats = [...new Set([...(known?.category_ids ?? []), ...(catsByItem.get(id) ?? [])])];
    const parsed = parseItem(it, optionDefs, cats);
    if (!parsed) continue;
    menu.items.set(id, parsed);
    out.push(parsed);
  }
  return out;
}

export function parseMenu(assortment: unknown): Menu {
  const categories: MenuCategory[] = [];
  collectCategories(arr(get(assortment, "categories")), categories);
  const items = new Map<string, MenuItem>();
  const menu: Menu = { categories, items, partial: false };
  // category membership from the tree itself (full menus list item_ids there)
  const tree = { categories: categories.map((c) => ({ id: c.id, item_ids: c.item_ids })), items: get(assortment, "items"), options: get(assortment, "options") };
  mergeItems(menu, tree);
  menu.partial = get(assortment, "loading_strategy") === "partial" || (items.size === 0 && categories.length > 0);
  return menu;
}

/** Find a category by id, exact slug, exact name, then slug/name substring. */
export function findCategory(menu: Menu, query: string): MenuCategory | undefined {
  const q = query.trim().toLowerCase();
  const cs = menu.categories;
  return (
    cs.find((c) => c.id === query) ??
    cs.find((c) => c.slug?.toLowerCase() === q) ??
    cs.find((c) => c.name.toLowerCase() === q) ??
    cs.find((c) => (c.slug ?? "").toLowerCase().includes(q)) ??
    cs.find((c) => c.name.toLowerCase().includes(q))
  );
}

/** Snippets like "1,20€/kg", "€0.37 per piece", "τιμή ανά κιλό 3.50" that some stores put in descriptions. */
export function unitPriceFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m =
    text.match(/(?:€\s*)?\d+(?:[.,]\d+)?\s*(?:€|eur)?\s*(?:\/|per|ανά)\s*(?:kg|kilo|κιλό|l|lt|litre|liter|λίτρο|100\s?g|100\s?ml|τεμ\S*|piece|pc)\b/i) ??
    text.match(/(?:τιμή|price)\s+(?:ανά|per)\s+(?:κιλό|kg|λίτρο|litre|l)\s*[:\-]?\s*€?\s*\d+(?:[.,]\d+)?/i);
  return m ? m[0].replace(/\s+/g, " ").trim() : undefined;
}

/**
 * Price fields for one item. [OBSERVED] For sold-by-weight items `price` (= sell_by_weight_config.price_per_kg)
 * is per kg; one step of `grams_per_step` costs price_per_kg * grams / 1000 (e.g. halloumi ~250 g: price 1980 = 19.80/kg).
 */
export function priceFields(item: MenuItem, currency: string | undefined): Obj {
  if (item.weight) {
    const stepPrice = Math.round((item.weight.price_per_kg * item.weight.grams_per_step) / 1000);
    return compact({
      sold_by_weight: true,
      price_per_kg: moneyText(item.weight.price_per_kg, currency),
      step: `${item.weight.grams_per_step} g`,
      price: `~${moneyText(stepPrice, currency)} per ${item.weight.grams_per_step} g step (estimate; billed by actual weight)`,
      price_minor: stepPrice,
    });
  }
  const up = item.unit_price;
  return compact({
    price: moneyText(item.price, currency),
    price_minor: item.price,
    pack: item.unit_info,
    unit_price:
      up && !(up.unit === "piece" && item.unit_info && /^1\s*pc/.test(item.unit_info))
        ? `${moneyText(up.price, currency)}/${up.base !== 1 ? `${up.base} ` : ""}${UNIT_ABBR[up.unit] ?? up.unit}`
        : undefined,
  });
}

export function menuItemSummary(item: MenuItem, currency: string | undefined, descMax = 110): Obj {
  const required = item.option_groups.filter((g) => g.min > 0).length;
  return compact({
    item_id: item.id,
    name: item.name,
    ...priceFields(item, currency),
    unit_price_text: item.unit_price ? undefined : unitPriceFromText(item.description),
    description: clip(item.description, descMax),
    min_qty: item.min_qty,
    max_qty: item.max_qty,
    unavailable: item.available ? undefined : (item.disabled_reason ?? true),
    options: item.option_groups.length ? `${item.option_groups.length} groups${required ? `, ${required} required` : ""} (see get_item_options)` : undefined,
    alcohol: item.alcohol_permille > 0 ? true : undefined,
  });
}

/** Pull any http(s) URLs out of an unknown blob (for 3DS redirect detection). */
export function findUrls(v: unknown, out: string[] = [], depth = 8): string[] {
  if (depth <= 0 || v === null || v === undefined) return out;
  if (typeof v === "string") {
    if (/^https?:\/\//i.test(v) && !out.includes(v)) out.push(v);
  } else if (Array.isArray(v)) {
    for (const x of v) findUrls(x, out, depth - 1);
  } else if (typeof v === "object") {
    for (const x of Object.values(v)) findUrls(x, out, depth - 1);
  }
  return out;
}

/** Flat price pair used by every tool: { key: "16.90 EUR", key_minor: 1690 } (empty when the amount is unknown). */
export function priced(key: string, minor: unknown, currency: string | undefined): Obj {
  const m = num(minor);
  if (m === undefined) return {};
  return { [key]: moneyText(m, currency), [`${key}_minor`]: m };
}
