/**
 * Shopping-list engine: parse free-text lines, rank a venue's search results with our own relevance filter
 * (Wolt's in-venue search is broad and noisy: "cat litter" returns Schweppes and glitter glue), and pick
 * quantities. Pure functions; I/O lives in tools.ts.
 */
import type { Menu, MenuItem } from "./format.js";

// ---------------------------------------------------------------- line parsing

export interface SizeHint {
  /** "g" | "ml" | "pcs" */
  unit: "g" | "ml" | "pcs";
  min: number;
  max: number;
}

export interface ParsedLine {
  /** the text as given */
  line: string;
  /** search text sent to Wolt (quantity and size removed) */
  query: string;
  /** normalised (stemmed) query tokens used for matching */
  tokens: string[];
  /** the query words without stop words, unstemmed (for follow-up searches) */
  words: string[];
  /** how many packs/items (x2, 2x, 2 pcs) */
  quantity: number;
  size?: SizeHint;
}

const STOP = new Set(["for", "the", "of", "and", "a", "an", "with", "in", "to", "some", "pack", "packs", "bottle", "bottles", "fresh"]);

const UNIT: Record<string, { unit: SizeHint["unit"]; factor: number }> = {
  kg: { unit: "g", factor: 1000 },
  kilo: { unit: "g", factor: 1000 },
  g: { unit: "g", factor: 1 },
  gr: { unit: "g", factor: 1 },
  grams: { unit: "g", factor: 1 },
  l: { unit: "ml", factor: 1000 },
  lt: { unit: "ml", factor: 1000 },
  ltr: { unit: "ml", factor: 1000 },
  litre: { unit: "ml", factor: 1000 },
  liter: { unit: "ml", factor: 1000 },
  ml: { unit: "ml", factor: 1 },
  cl: { unit: "ml", factor: 10 },
  pcs: { unit: "pcs", factor: 1 },
  pc: { unit: "pcs", factor: 1 },
  pieces: { unit: "pcs", factor: 1 },
};

const num = (s: string) => Number(s.replace(",", "."));

/** Simple English stemming that is good enough for product names (tomatoes -> tomato, bags -> bag). */
export function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(oes|ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’`]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(stem);
}

export function parseLine(input: string): ParsedLine {
  let t = ` ${input.toLowerCase().replace(/[×*]/g, "x").replace(/[–—]/g, "-")} `;
  let quantity = 1;
  let size: SizeHint | undefined;

  // quantity: "x2", "2x", "2 x" (not followed by a unit)
  const q = t.match(/\sx\s?(\d{1,2})(?=\s)/) ?? t.match(/\s(\d{1,2})\s?x(?=\s)/);
  if (q) {
    quantity = Number(q[1]);
    t = t.replace(q[0], " ");
  }
  // size range "70-90 l"
  const r = t.match(/\s(\d+(?:[.,]\d+)?)\s?-\s?(\d+(?:[.,]\d+)?)\s?(kg|kilo|grams|gr|g|ltr|lt|litre|liter|l|ml|cl|pcs|pc|pieces)(?=\s)/);
  if (r) {
    const u = UNIT[r[3]!]!;
    size = { unit: u.unit, min: num(r[1]!) * u.factor, max: num(r[2]!) * u.factor };
    t = t.replace(r[0], " ");
  } else {
    const s = t.match(/\s(\d+(?:[.,]\d+)?)\s?(kg|kilo|grams|gr|g|ltr|lt|litre|liter|l|ml|cl|pcs|pc|pieces)(?=\s)/);
    if (s) {
      const u = UNIT[s[2]!]!;
      const v = num(s[1]!) * u.factor;
      size = { unit: u.unit, min: v, max: v };
      t = t.replace(s[0], " ");
    }
  }
  // bare number: pack count ("eggs 12") when >= 4, otherwise a quantity ("bananas 2")
  const b = t.match(/\s(\d{1,3})(?=\s)/);
  if (b) {
    const v = Number(b[1]);
    if (v >= 4 && !size) size = { unit: "pcs", min: v, max: v };
    else if (v < 4 && quantity === 1) quantity = v;
    t = t.replace(b[0], " ");
  }
  const query = t.replace(/\s+/g, " ").trim();
  const words = query.replace(/['’`]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w));
  const tokens = words.map(stem);
  return { line: input.trim(), query: query || input.trim(), tokens, words, quantity: Math.max(1, quantity), size };
}

/**
 * Extra searches when the first one finds too little (Wolt's search is literal: "liquid laundry detergent lavender"
 * returns 1 item, "beef for stew" none): the query without stop words, the longest word with its left neighbour,
 * the longest word alone, and a synonym swap ("rubbish bags" -> "garbage bags"). At most 3.
 */
export function fallbackQueries(line: ParsedLine): string[] {
  const out: string[] = [];
  const add = (q: string) => {
    const t = q.trim();
    if (t && t !== line.query && !out.includes(t)) out.push(t);
  };
  const w = line.words;
  if (w.length) add(w.join(" "));
  for (let i = 0; i < w.length; i++) {
    const g = SYNONYM_WORDS.find((x) => x.includes(w[i]!.toLowerCase()) || x.includes(stem(w[i]!.toLowerCase())));
    if (g) {
      const alt = g.find((x) => x !== w[i] && x !== stem(w[i]!));
      if (alt) add(w.map((x, j) => (j === i ? alt : x)).join(" "));
    }
  }
  if (w.length >= 2) {
    let li = 0;
    w.forEach((x, i) => {
      if (x.length > w[li]!.length) li = i;
    });
    if (li > 0) add(`${w[li - 1]} ${w[li]}`);
    else add(`${w[0]} ${w[1]}`);
    add(w[li]!);
  }
  return out.slice(0, 3);
}

// ---------------------------------------------------------------- pack size of an item

/** Pack size from unit_info ("12 pcs", "500 g", "2 l") or the name ("..., 2 L", "70L", "12x"). */
export function itemSize(item: MenuItem): SizeHint | undefined {
  if (item.weight) return { unit: "g", min: item.weight.grams_per_step, max: item.weight.grams_per_step };
  const texts = [item.unit_info ?? "", item.name];
  for (const text of texts) {
    const t = ` ${text.toLowerCase()} `;
    const m = t.match(/(\d+(?:[.,]\d+)?)\s?(kg|g|gr|ml|cl|lt|ltr|l|pcs|pc)(?![\p{L}])/u);
    if (m) {
      const u = UNIT[m[2]!]!;
      const v = num(m[1]!) * u.factor;
      if (!(u.unit === "pcs" && v === 1 && text === item.unit_info)) return { unit: u.unit, min: v, max: v };
    }
  }
  return undefined;
}

/** Every "<number> <unit>" in a text (for capacity hints such as "rubbish bags 70-90 l" vs "Bin Bags 80L"). */
function sizesIn(text: string): SizeHint[] {
  const out: SizeHint[] = [];
  for (const m of text.toLowerCase().matchAll(/(\d+(?:[.,]\d+)?)\s?(kg|g|gr|ml|cl|lt|ltr|l|pcs|pc)(?![\p{L}])/gu)) {
    const u = UNIT[m[2]!]!;
    const v = num(m[1]!) * u.factor;
    out.push({ unit: u.unit, min: v, max: v });
  }
  return out;
}

/** 1 = matches the hint, falls off with the log-ratio; undefined = not comparable. */
export function sizeCloseness(hint: SizeHint, s: SizeHint | undefined): number | undefined {
  if (!s || s.unit !== hint.unit) return undefined;
  const v = s.min;
  if (v >= hint.min && v <= hint.max) return 1;
  const ref = v < hint.min ? hint.min : hint.max;
  const ratio = Math.abs(Math.log(v / ref));
  return Math.max(0, 1 - ratio / Math.log(3)); // 3x off -> 0
}

// ---------------------------------------------------------------- flags

const EXPIRING = /expir|short[- ]?dated|best before|λήξη/i;

export function itemFlags(item: MenuItem, categoryNames: string[]): string[] {
  const f: string[] = [];
  const raw = item.raw;
  if (item.weight) f.push("sold_by_weight");
  if (categoryNames.some((c) => EXPIRING.test(c)) || EXPIRING.test(item.name) || EXPIRING.test(item.description ?? "")) f.push("expiring_soon");
  const orig = typeof raw.original_price === "number" ? raw.original_price : undefined;
  if ((orig !== undefined && orig > item.price) || raw.item_price_discount_validity_period) f.push("promo");
  const bal = typeof raw.purchasable_balance === "number" ? raw.purchasable_balance : undefined;
  if (bal !== undefined && bal > 0 && bal <= 3 && !item.weight) f.push(`only_${bal}_left`);
  if (item.max_qty) f.push(`max_${item.max_qty}`);
  if (item.alcohol_permille > 0) f.push("alcohol");
  else if (item.restrictions.length) f.push("age_restricted");
  if (!item.available) f.push("unavailable");
  return f;
}

// ---------------------------------------------------------------- ranking

export interface Favourite {
  item_id: string;
  name: string;
  /** what the user calls it ("the usual shampoo"); matched against list lines */
  label?: string;
}

export interface RankContext {
  menu: Menu;
  /** lower-cased words/brands to avoid */
  avoid: string[];
  favourites: Favourite[];
  /** restrict to items whose category (or parent) name/slug contains this */
  category?: string;
}

export interface Candidate {
  item: MenuItem;
  score: number;
  relevance: number;
  /** all line words appear in the product name */
  fullName: boolean;
  flags: string[];
  favourite?: boolean;
  categories: string[];
}

function categoryNames(menu: Menu, item: MenuItem): string[] {
  const names: string[] = [];
  for (const id of item.category_ids) {
    let c = menu.categories.find((x) => x.id === id);
    let guard = 0;
    while (c && guard++ < 4) {
      if (!names.includes(c.name)) names.push(c.name);
      c = c.parent_id ? menu.categories.find((x) => x.id === c!.parent_id) : undefined;
    }
  }
  return names;
}

/** Words that turn an ingredient into a dish, flavour or drink ("shrimp" -> "shrimp pasta meal"). Stemmed. */
const DISH_WORDS = new Set(
  [
    "meal", "pasta", "pizza", "sandwich", "wrap", "salad", "soup", "sauce", "snack", "crisps", "chips", "flavour", "flavor",
    "flavoured", "cake", "bread", "drink", "juice", "smoothie", "yoghurt", "yogurt", "dip", "pie", "pickled", "candy",
    "chocolate", "biscuit", "cookie", "bar", "cereal", "puree", "paste", "powder", "seasoning", "rolls", "soya", "cracker",
    "crackers", "croquette", "croquettes", "mix", "stock",
  ].map(stem),
);

/** Small synonym groups for grocery English. */
const SYNONYM_WORDS: string[][] = [
  ["rubbish", "garbage", "trash", "bin", "refuse", "waste"],
  ["mince", "minced", "ground"],
  ["shrimp", "prawn"],
  ["bleached", "blond", "blonde", "blonder", "lightened"],
  ["cloth", "wipe", "towel"],
  ["beetroot", "beet"],
  ["stew", "stewing", "braising", "casserole", "stifado", "kokkinisto", "cube", "diced", "chunk"],
  ["mayonnaise", "mayo"],
  ["courgette", "zucchini"],
  ["aubergine", "eggplant"],
  ["coriander", "cilantro"],
];
/** compared after stemming */
const SYNONYMS: string[][] = SYNONYM_WORDS.map((g) => g.map(stem));

function variants(q: string): string[] {
  const g = SYNONYMS.find((x) => x.includes(q));
  return g ? g : [q];
}

function tokenMatch(q: string, words: string[]): boolean {
  return variants(q).some((v) => words.some((w) => w === v || (v.length >= 4 && w.length >= 4 && (w.startsWith(v) || v.startsWith(w)))));
}

/** Does a favourite fit this line? All line tokens appear in its label or name. */
export function favouriteFits(fav: Favourite, line: ParsedLine): boolean {
  if (line.tokens.length === 0) return false;
  const words = tokenize(`${fav.label ?? ""} ${fav.name}`);
  return line.tokens.every((t) => tokenMatch(t, words));
}

/**
 * Score search results for one line. `order` = Wolt's ranking (index in the search response).
 * Returns qualifying candidates, best first.
 */
export function rankCandidates(line: ParsedLine, results: MenuItem[], ctx: RankContext): Candidate[] {
  const strict = rankWith(line, results, ctx, 0.6);
  // nothing fully relevant: accept partial matches (at least half the words, one in the name) - caller marks them ambiguous
  return strict.length ? strict : rankWith(line, results, ctx, 0.5);
}

function rankWith(line: ParsedLine, results: MenuItem[], ctx: RankContext, minRelevance: number): Candidate[] {
  const n = Math.max(1, results.length);
  const out: Candidate[] = [];
  const favIds = new Set(ctx.favourites.filter((f) => favouriteFits(f, line)).map((f) => f.item_id));
  results.forEach((item, rank) => {
    if (!item.available) return;
    const cats = categoryNames(ctx.menu, item);
    if (ctx.category) {
      const c = ctx.category.toLowerCase();
      if (!cats.some((x) => x.toLowerCase().includes(c))) return;
    }
    const nameWords = tokenize(item.name);
    const catWords = tokenize(cats.join(" "));
    const descWords = tokenize(item.description ?? "").slice(0, 60);
    const toks = line.tokens.length ? line.tokens : tokenize(line.query);
    let inName = 0;
    let inCat = 0;
    let inDesc = 0;
    for (const t of toks) {
      if (tokenMatch(t, nameWords)) inName++;
      else if (tokenMatch(t, catWords)) inCat++;
      else if (tokenMatch(t, descWords)) inDesc++;
    }
    const k = toks.length || 1;
    const relevance = (inName + 0.75 * inCat + 0.4 * inDesc) / k;
    const fav = favIds.has(item.id);
    // must match in the name, or (e.g. "fabric softener" -> "Comfort Gold, 4 L") fully in its category
    if (!fav && ((inName === 0 && inCat < k) || relevance < minRelevance)) return;

    let score = 3 * (inName / k) + 0.9 * (inCat / k) + 0.4 * (inDesc / k);
    // phrase bonus: the query words appear consecutively in the name
    if (k > 1 && ` ${nameWords.join(" ")} `.includes(` ${toks.join(" ")} `)) score += 0.6;
    // the phrase used as a flavour/ingredient ("Sour Cream & Onion" crisps, "Dough with Pork Mince")
    if (k >= 1) {
      const phrase = toks.join(" ");
      const low = ` ${nameWords.join(" ")} `;
      const raw = item.name.toLowerCase();
      const flavour =
        new RegExp(`(with|flavou?r(ed)?)\\s+(\\S+\\s+){0,2}${toks[0]}`).test(raw) || new RegExp(`${toks[toks.length - 1]}\\w*\\s*(&|and\\s|flavou?r)`).test(raw);
      if (flavour && low.includes(` ${phrase.split(" ")[0]} `)) score -= 0.5;
    }
    // shorter names win among equal matches ("Bananas" over "Banana Bread Mix")
    score -= 0.06 * Math.max(0, nameWords.length - k - 3);
    // Wolt's own order as a weak prior
    score += 0.5 * (1 - rank / n);
    // pack size closeness to the hint, or a capacity number in the name ("80L" for "70-90 l")
    if (line.size) {
      const c = sizeCloseness(line.size, itemSize(item)) ?? Math.max(-1, ...sizesIn(item.name).map((s) => sizeCloseness(line.size!, s) ?? -1));
      if (c >= 0) score += 0.9 * c - 0.3;
      if (line.size.unit === "g" && line.size.min >= 500 && item.weight) score += 0.3; // "tomatoes 1 kg" -> loose produce
    }
    // domain sanity: pet / baby products only when the line asks for them ("beef for stew" is not cat food)
    const catText = cats.join(" ").toLowerCase();
    if (/pets?|cat food|dog food|baby/.test(catText) && !toks.some((t) => /^(pet|cat|dog|kitten|puppy|baby|kid|infant)$/.test(t))) score -= 1.2;
    // prepared dishes / flavoured variants when the line asks for the ingredient ("Frozen Shrimp Pasta Meal", "Banana drink")
    const extra = nameWords.filter((w) => !toks.includes(w));
    if (extra.some((w) => DISH_WORDS.has(w))) score -= 0.6;
    const flags = itemFlags(item, cats);
    if (flags.includes("expiring_soon")) score -= 1;
    const hay = `${item.name} ${cats.join(" ")}`.toLowerCase();
    if (ctx.avoid.some((a) => a && hay.includes(a))) score -= 5;
    if (fav) score += 10;
    out.push({ item, score, relevance: Math.min(1, relevance), fullName: inName === k, flags, favourite: fav || undefined, categories: cats });
  });
  return out.sort((a, b) => b.score - a.score);
}

export type LineStatus = "found" | "ambiguous" | "not_found";

/** found: clear winner; ambiguous: the top two are close and different products; not_found: nothing qualifies. */
export function lineStatus(c: Candidate[]): LineStatus {
  if (c.length === 0) return "not_found";
  if (c[0]!.favourite) return "found";
  if (c[0]!.relevance < 0.75) return "ambiguous";
  // close scores across different (leaf) categories = genuinely different products,
  // unless both name every word of the line ("Onions" vs "Bio Onions" are the same kind of thing)
  const [a, b] = c;
  if (b && a!.score - b.score < 0.15 && a!.categories[0] !== b.categories[0] && !(a!.fullName && b.fullName)) return "ambiguous";
  return "found";
}

/** Basket quantity for a chosen item: packs, or grams for sold-by-weight items. */
export function suggestQuantity(line: ParsedLine, item: MenuItem): { count?: number; grams?: number } {
  if (item.weight) {
    const per = line.size?.unit === "g" ? line.size.max : line.size?.unit === "pcs" ? line.size.max * item.weight.grams_per_step : item.weight.grams_per_step;
    return { grams: Math.max(item.weight.grams_per_step, per * line.quantity) };
  }
  return { count: line.quantity };
}
