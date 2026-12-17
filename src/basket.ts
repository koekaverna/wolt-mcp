/**
 * Basket line model, option resolution, weighted items and the three wire formats. Pure functions, no I/O.
 *
 * Wire formats (docs/wolt-api.md sections 6-9):
 *   basket POST item     {id, count, name, price: LINE TOTAL, options:[{id, values:[{id,count,price}]}],
 *                         substitution_settings, weighted_item_info?:{count, purchased_weight_in_grams, weighted_item_input_type}}  [OBSERVED LIVE]
 *   checkout menu_items  {id, count, weighted?, options:[{id, values:[{id,price,count}]}], base_price, end_amount, category_id, ...}  [OBSERVED LIVE]
 *   purchase items       full item: {id, configIndex, count, weighted_item_info?, name:[{value,lang}], baseprice, end_amount, options:[{type,id,name:[..],values:[{count,name:[..],price,id}]}], ...}  [BUNDLE]
 * Internally lines keep options without prices; prices are attached from the menu on output.
 */
import { arr, get, isObj, num, oid, str, type Menu, type MenuItem, type Obj } from "./format.js";

export interface OptionSel {
  id: string;
  values: Array<{ id: string; count: number }>;
}

/**
 * Sold-by-weight quantity. [BUNDLE + OBSERVED LIVE basket round-trip]
 *  - input "number_of_items" (e.g. "Halloumi ~250 g"): the user picks a number of pieces (steps);
 *    grams = steps * grams_per_step; basket count = steps.
 *  - input "grams" (e.g. "Tomatoes", step 1000 g): the user picks a weight; basket count = 1.
 * Price = round(price_per_kg * grams / 1000).
 */
export interface WeightQty {
  input: "grams" | "number_of_items";
  steps: number;
  grams: number;
}

export interface BasketLine {
  item_id: string;
  count: number;
  options: OptionSel[];
  name?: string;
  /** unit price incl. options, minor units, as last known (server line price / count) */
  unit_price?: number;
  /** last known line total from the server */
  line_price?: number;
  substitution_settings?: unknown;
  weight?: WeightQty;
}

export interface Selection {
  option_id: string;
  value_id: string;
  count?: number;
}

/** Canonical key: same item + same options = same line. */
export function lineKey(itemId: string, options: OptionSel[]): string {
  const parts = options
    .map((o) => `${o.id}=${[...o.values].sort((a, b) => a.id.localeCompare(b.id)).map((v) => `${v.id}x${v.count}`).join("+")}`)
    .sort();
  return `${itemId}|${parts.join(";")}`;
}

/** Accepts options as returned by the basket API in either array-or-map form. */
export function normalizeOptions(raw: unknown): OptionSel[] {
  const out: OptionSel[] = [];
  for (const o of arr(raw)) {
    if (!isObj(o)) continue;
    const id = str(o.id) ?? str(o.option_id);
    if (!id) continue;
    const values: Array<{ id: string; count: number }> = [];
    if (Array.isArray(o.values)) {
      for (const v of o.values) {
        if (typeof v === "string") values.push({ id: v, count: 1 });
        else if (isObj(v)) {
          const vid = str(v.id) ?? str(v.value_id);
          if (vid) values.push({ id: vid, count: num(v.count) ?? 1 });
        }
      }
    } else if (isObj(o.values)) {
      for (const [vid, c] of Object.entries(o.values)) values.push({ id: vid, count: num(c) ?? 1 });
    }
    if (values.length) out.push({ id, values });
  }
  return out;
}

/** [OBSERVED LIVE] basket GET can identify an option by the item-level reference id; lines always keep option_id. */
function canonicalOptions(options: OptionSel[], item: MenuItem | undefined): OptionSel[] {
  if (!item) return options;
  return options.map((o) => ({ ...o, id: item.option_groups.find((g) => g.ref_id === o.id)?.id ?? o.id }));
}

/**
 * Parse the server basket for one venue into lines. Unknown shapes -> [].
 * [OBSERVED LIVE] GET returns weighted lines as {count, price, weighted_item_info:{count, purchased_weight_in_grams}}
 * (no input type; it is taken from the menu item, falling back to count>1 => number_of_items).
 */
export function linesFromServerBasket(basket: unknown, menu?: Menu): BasketLine[] {
  const lines: BasketLine[] = [];
  for (const it of arr(get(basket, "items"))) {
    if (!isObj(it)) continue;
    const id = str(it.id) ?? oid(it.id) ?? str(it.item_id);
    if (!id) continue;
    const count = num(it.count) ?? 1;
    const p = num(it.price);
    const wi = it.weighted_item_info;
    let weight: WeightQty | undefined;
    if (isObj(wi) && num(wi.purchased_weight_in_grams) !== undefined) {
      const declared = str(wi.weighted_item_input_type);
      const fromMenu = menu?.items.get(id)?.weight?.input_type;
      const input = (declared ?? fromMenu ?? ((num(wi.count) ?? 1) > 1 ? "number_of_items" : "grams")) === "grams" ? "grams" : "number_of_items";
      weight = { input, steps: num(wi.count) ?? count, grams: num(wi.purchased_weight_in_grams)! };
    }
    lines.push({
      item_id: id,
      count,
      options: canonicalOptions(normalizeOptions(it.options), menu?.items.get(id)),
      name: str(it.name),
      // [OBSERVED] basket `price` is the LINE total (unit incl. options x count).
      unit_price: p !== undefined && count > 0 && !weight ? Math.round(p / count) : undefined,
      line_price: p,
      substitution_settings: it.substitution_settings ?? null,
      weight,
    });
  }
  return lines;
}

/**
 * Turn a requested quantity into a valid weight for a sold-by-weight item.
 * steps: number of pieces (number_of_items) or of grams_per_step increments (grams);
 * grams: target weight, rounded to the nearest step (min one step).
 * Limits [BUNDLE]: for "grams" items max_quantity_per_purchase / purchasable_balance are in grams,
 * for "number_of_items" items they count pieces.
 */
export function resolveWeight(item: MenuItem, req: { steps?: number; grams?: number }): { weight?: WeightQty; error?: string; note?: string } {
  const w = item.weight;
  if (!w) return { error: `"${item.name}" is not sold by weight` };
  const gps = w.grams_per_step > 0 ? w.grams_per_step : 1;
  let steps: number;
  let note: string | undefined;
  if (req.grams !== undefined) {
    steps = Math.max(1, Math.round(req.grams / gps));
    if (steps * gps !== req.grams) note = `"${item.name}": ${req.grams} g rounded to ${steps * gps} g (steps of ${gps} g)`;
  } else {
    steps = Math.max(1, Math.round(req.steps ?? 1));
  }
  const input = w.input_type === "grams" ? "grams" : "number_of_items";
  const raw = item.raw;
  const maxQ = num(raw.max_quantity_per_purchase);
  const minQ = num(raw.min_quantity_per_purchase);
  const balance = num(raw.purchasable_balance);
  const toSteps = (q: number) => (input === "grams" ? Math.floor(q / gps) : q);
  const limits = [maxQ, balance].filter((x): x is number => x !== undefined).map(toSteps);
  const maxSteps = limits.length ? Math.min(...limits) : undefined;
  if (maxSteps !== undefined && maxSteps <= 0) return { error: `"${item.name}" is not available in that quantity (none left)` };
  if (maxSteps !== undefined && steps > maxSteps) {
    return { error: `"${item.name}": at most ${input === "grams" ? `${maxSteps * gps} g` : `${maxSteps} pcs (~${maxSteps * gps} g)`} per order` };
  }
  if (minQ !== undefined && steps < toSteps(minQ)) steps = toSteps(minQ);
  return { weight: { input, steps, grams: steps * gps }, note };
}

function prerequisitesMet(prereqs: string[], selected: Set<string>): boolean {
  return prereqs.length === 0 || prereqs.some((p) => selected.has(p));
}

/**
 * Validate the model's selections against the menu, fill defaults for required single-choice
 * groups, and compute the unit price. Returns errors instead of throwing.
 */
export function resolveSelections(item: MenuItem, selections: Selection[]): { options: OptionSel[]; unitPrice: number; errors: string[]; notes: string[] } {
  const errors: string[] = [];
  const notes: string[] = [];
  const byGroup = new Map<string, Map<string, number>>();
  for (const s of selections) {
    const group = item.option_groups.find((g) => g.id === s.option_id || g.ref_id === s.option_id);
    if (!group) {
      errors.push(`option_id ${s.option_id} is not an option of "${item.name}" (valid: ${item.option_groups.map((g) => `${g.id} ${g.name}`).join(", ") || "none"})`);
      continue;
    }
    if (!group.values.some((v) => v.id === s.value_id)) {
      errors.push(`value_id ${s.value_id} is not a value of option "${group.name}" (valid: ${group.values.map((v) => `${v.id} ${v.name}`).join(", ")})`);
      continue;
    }
    const m = byGroup.get(group.id) ?? new Map<string, number>();
    m.set(s.value_id, (m.get(s.value_id) ?? 0) + (s.count ?? 1));
    byGroup.set(group.id, m);
  }

  const selectedValues = new Set<string>();
  for (const m of byGroup.values()) for (const v of m.keys()) selectedValues.add(v);

  // Fill defaults / check required groups. Iterate twice so prerequisites set by defaults are seen.
  for (let pass = 0; pass < 2; pass++) {
    for (const g of item.option_groups) {
      if (byGroup.has(g.id) || g.min <= 0) continue;
      if (!prerequisitesMet(g.prerequisite_values, selectedValues)) continue;
      if (g.default_value && g.values.some((v) => v.id === g.default_value) && g.min === 1) {
        byGroup.set(g.id, new Map([[g.default_value, 1]]));
        selectedValues.add(g.default_value);
        const dv = g.values.find((v) => v.id === g.default_value);
        notes.push(`"${g.name}" defaulted to "${dv?.name ?? g.default_value}"`);
      } else if (pass === 1) {
        errors.push(`required option "${g.name}" (option_id ${g.id}) needs ${g.min}${g.max && g.max !== g.min ? `-${g.max}` : ""} selection(s) from: ${g.values.map((v) => `${v.id} ${v.name}`).join(", ")}`);
      }
    }
  }

  const options: OptionSel[] = [];
  let unitPrice = item.price;
  for (const g of item.option_groups) {
    const m = byGroup.get(g.id);
    if (!m) continue;
    if (!prerequisitesMet(g.prerequisite_values, selectedValues)) {
      errors.push(`option "${g.name}" is only available when one of these values is selected: ${g.prerequisite_values.join(", ")}`);
      continue;
    }
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    if (total < g.min) errors.push(`option "${g.name}" needs at least ${g.min} selection(s), got ${total}`);
    if (g.max !== undefined && g.max > 0 && total > g.max) errors.push(`option "${g.name}" allows at most ${g.max} selection(s), got ${total}`);
    const values: Array<{ id: string; count: number }> = [];
    for (const [vid, count] of m) {
      const v = g.values.find((x) => x.id === vid);
      if (!v) continue;
      const single = v.max ?? g.max_single_selections;
      if (single !== undefined && single > 0 && count > single) errors.push(`value "${v.name}" in "${g.name}" can be chosen at most ${single} time(s)`);
      values.push({ id: vid, count });
    }
    options.push({ id: g.id, values });
  }
  unitPrice += optionsPrice(item, options);
  return { options, unitPrice, errors, notes };
}

/**
 * Price of the chosen option values per unit. [BUNDLE] free selections make the MOST expensive
 * values free: value prices (repeated by count) are sorted descending and the first `free_selections` dropped.
 */
export function optionsPrice(item: MenuItem, options: OptionSel[]): number {
  let total = 0;
  for (const o of options) {
    const g = item.option_groups.find((x) => x.id === o.id);
    const prices = o.values.flatMap((v) => Array<number>(v.count).fill(g?.values.find((x) => x.id === v.id)?.price ?? 0)).sort((a, b) => b - a);
    total += prices.slice(g?.free_selections ?? 0).reduce((a, b) => a + b, 0);
  }
  return total;
}

/** Unit price of a (non-weighted) line using current menu prices; falls back to the last known price. */
export function priceLine(line: BasketLine, menu: Menu): number | undefined {
  const item = menu.items.get(line.item_id);
  if (!item) return line.unit_price;
  if (line.weight && item.weight) return Math.round((item.weight.price_per_kg * line.weight.grams) / 1000);
  return item.price + optionsPrice(item, line.options);
}

/** Line total: weighted = round(price_per_kg * grams / 1000) [BUNDLE 708927.V]; otherwise unit * count. */
export function lineTotal(line: BasketLine, menu: Menu): number | undefined {
  const item = menu.items.get(line.item_id);
  if (line.weight) {
    const ppk = item?.weight?.price_per_kg;
    return ppk !== undefined ? Math.round((ppk * line.weight.grams) / 1000) : line.line_price;
  }
  const unit = priceLine(line, menu);
  return unit !== undefined ? unit * line.count : line.line_price;
}

/**
 * [OBSERVED LIVE, wolt.com basket and checkout requests] wire options use the item-level reference id
 * (item.options[].id, not option_id); values carry the value's unit price:
 *   [{ id: ITEM_OPTION_REF_ID, values: [{ id: VALUE_ID, count, price }] }]
 */
export function wireOptions(line: BasketLine, menu: Menu): Obj[] {
  const item = menu.items.get(line.item_id);
  return line.options.map((o) => {
    const g = item?.option_groups.find((x) => x.id === o.id);
    return {
      id: g?.ref_id ?? o.id,
      values: o.values.map((v) => {
        const price = g?.values.find((x) => x.id === v.id)?.price;
        return price !== undefined ? { id: v.id, count: v.count, price } : { id: v.id, count: v.count };
      }),
    };
  });
}

function substitution(line: BasketLine): Obj {
  const s = line.substitution_settings;
  return isObj(s) && typeof s.is_allowed === "boolean" ? { is_allowed: s.is_allowed, ...(str(s.comment) ? { comment: s.comment } : {}) } : { is_allowed: true };
}

/**
 * Body item for POST /order-xp/v1/baskets [OBSERVED LIVE, incl. weighted lines]:
 * { id, count, name, price: LINE TOTAL, options, substitution_settings, weighted_item_info? }
 * Weighted: count = steps for "number_of_items", 1 for "grams";
 *   weighted_item_info = {count: same, purchased_weight_in_grams, weighted_item_input_type}.
 */
export function toBasketItemLine(line: BasketLine, menu: Menu): Obj {
  const item = menu.items.get(line.item_id);
  const out: Obj = {
    id: line.item_id,
    count: line.weight ? (line.weight.input === "number_of_items" ? line.weight.steps : 1) : line.count,
    name: item?.name ?? line.name ?? "",
    price: lineTotal(line, menu) ?? 0,
    options: wireOptions(line, menu),
    substitution_settings: substitution(line),
  };
  if (line.weight) {
    out.weighted_item_info = {
      count: line.weight.input === "number_of_items" ? line.weight.steps : 1,
      purchased_weight_in_grams: line.weight.grams,
      weighted_item_input_type: line.weight.input,
    };
  }
  return out;
}

/** [BUNDLE] exclude_* flags come from the item's can_be_promoted {credits, venue, basket}. */
function excludes(item: MenuItem | undefined): { exclude_from_credits: boolean; exclude_from_discounts: boolean; exclude_from_discounts_min_basket: boolean } {
  const cbp = item?.raw.can_be_promoted;
  return {
    exclude_from_credits: isObj(cbp) && cbp.credits === false,
    exclude_from_discounts: isObj(cbp) && cbp.venue === false,
    exclude_from_discounts_min_basket: isObj(cbp) && cbp.basket === false,
  };
}

function restrictionsOf(item: MenuItem | undefined): Obj[] {
  return (item?.restrictions ?? []).filter(isObj).map((r) => ({ age_limit: r.age_limit ?? null, type: r.type }));
}

function weightedInfo(line: BasketLine, item: MenuItem | undefined): Obj | undefined {
  if (!line.weight) return undefined;
  return {
    count: line.weight.input === "number_of_items" ? line.weight.steps : 1,
    purchased_weight_in_grams: line.weight.grams,
    weighted_item_input_type: line.weight.input,
    price_per_kg: item?.weight?.price_per_kg,
    grams_per_step: item?.weight?.grams_per_step,
  };
}

/**
 * purchase_plan.menu_items[] entry [BUNDLE builder 86262, keys match the OBSERVED LIVE capture; weighted lines OBSERVED LIVE]:
 * { id, count (1 for weighted), weighted?:{count, purchased_weight_in_grams, weighted_item_input_type, price_per_kg, grams_per_step},
 *   options:[{id, values:[{id, price, count}]}], base_price (unit, or price per kg), end_amount (line total),
 *   category_id, category_ids, exclude_*, alcohol_permille, restrictions }
 */
export function toMenuItemLine(line: BasketLine, menu: Menu): Obj {
  const item = menu.items.get(line.item_id);
  const out: Obj = {
    id: line.item_id,
    count: line.weight ? 1 : line.count,
    options: wireOptions(line, menu).map((o) => ({ id: o.id, values: arr(o.values).map((v) => ({ id: get(v, "id"), price: get(v, "price"), count: get(v, "count") })) })),
    base_price: line.weight ? (item?.weight?.price_per_kg ?? 0) : (priceLine(line, menu) ?? 0),
    end_amount: lineTotal(line, menu) ?? 0,
    category_id: item?.category_ids[0] ?? "",
    category_ids: item?.category_ids ?? [],
    ...excludes(item),
    alcohol_permille: item?.alcohol_permille ?? 0,
    restrictions: restrictionsOf(item),
  };
  const w = weightedInfo(line, item);
  if (w) out.weighted = w;
  const orig = num(item?.raw.original_price);
  if (orig !== undefined) out.original_price = orig;
  return out;
}
