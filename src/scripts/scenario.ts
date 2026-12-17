/**
 * Scenario benchmark: a real weekly grocery list through the MCP server over stdio (anonymous tools only).
 * Compares the old path (one get_menu query per line, Wolt's own order) with resolve_list (one call), then runs
 * compare_venues over three stores. Reports tool calls, response characters, correct-first-candidate counts, time.
 *
 *   SCENARIO_LAT=.. SCENARIO_LON=.. node dist/scripts/scenario.js [venue] [--skip-before] [--skip-compare]
 * Location comes from env (SCENARIO_LAT/LON, else WOLT_LAT/LON); a temporary state dir is used (no favourites).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

/** [line, regex the right product's name must match] */
export const LIST: Array<[string, RegExp]> = [
  ["domestos x2", /domestos/i],
  // the store stocks no lavender liquid detergent: any liquid laundry detergent counts
  ["liquid laundry detergent lavender", /laundry.*detergent|detergent.*laundry|lavender.*(liquid|wash)/i],
  // fabric softeners are often named by brand only ("Comfort Gold ...")
  ["fabric softener", /softener|fabric conditioner|comfort|lenor|softlan/i],
  ["cloth roll", /tear\W*n\W*wipe/i],
  ["cat litter", /litter/i],
  ["John Frieda Dream Curls shampoo", /^(?=.*dream curls)(?=.*shampoo)/i],
  ["hair mask for bleached hair", /^(?=.*mask)(?=.*(blond|bleach|lighten))/i],
  ["rubbish bags 70-90 l", /^(?=.*bag)(?=.*(bin|garbage|rubbish|trash|refuse|waste))/i],
  ["eggs 12", /^(?=.*egg)(?=.*12)/i],
  ["milk 2 l", /^(?=.*milk)(?=.*2\s?l)/i],
  ["butter 250 g", /^(?!.*peanut)(?=.*butter)(?=.*250)/i],
  ["sour cream", /sour cream/i],
  ["mayonnaise", /mayo/i],
  ["frozen shrimp", /shrimp|prawn/i],
  ["frozen cod fillet", /\bcod\b/i],
  ["pork mince 0.5 kg", /^(?=.*pork)(?=.*minc)/i],
  ["beef for stew", /^(?=.*beef)(?=.*(stew|stifado|cubes|chuck|diced|braising|kokkinisto))/i],
  ["sliced cheese 300 g", /^(?=.*cheese)(?=.*slice)/i],
  ["ham 300 g", /\bham\b/i],
  ["cooked beetroot", /^(?=.*beetroot)(?=.*(cooked|steamed|boiled))/i],
  ["tomatoes 1 kg", /^(?!.*(paste|puree|sauce|cherry|sun|juice|tin|chopped|peeled|ground)).*tomato/i],
  ["cucumbers 1 kg", /^(?!.*pickl).*cucumber/i],
  ["bananas", /^(?!.*(bread|chip|cake|bar|yog|juice|milk|smoothie|dried|drink|kiddo)).*banana/i],
  ["cabbage", /^(?!.*(salad|pickl|sauerkraut|roll)).*cabbage/i],
  ["potatoes 1 kg", /^(?!.*(chip|crisp|fries|wedge|salad|mash|puree|sweet|mediterranean)).*potato/i],
  ["carrots", /^(?!.*(cake|juice|baby|grated|mix)).*carrot/i],
  ["onions", /^(?!.*(ring|soup|chip|crisp|powder|fried|spring)).*onion/i],
  ["dill", /^(?!.*pickl).*\bdill\b/i],
];

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const venue = args.find((a) => !a.startsWith("--")) ?? "wolt-market-limassol-west1";
  const lat = process.env.SCENARIO_LAT ?? process.env.WOLT_LAT;
  const lon = process.env.SCENARIO_LON ?? process.env.WOLT_LON;
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDir = await mkdtemp(join(tmpdir(), "wolt-mcp-scenario-"));
  const env: Record<string, string> = { ...getDefaultEnvironment(), WOLT_STATE_DIR: stateDir };
  if (lat && lon) Object.assign(env, { WOLT_LAT: lat, WOLT_LON: lon });
  const client = new Client({ name: "scenario", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(here, "..", "index.js")], env, stderr: "ignore" }));
  const call = async (name: string, a: J): Promise<{ text: string; json: J; ms: number; isError: boolean }> => {
    const t0 = Date.now();
    const r = (await client.callTool({ name, arguments: a }, undefined, { timeout: 180_000 })) as { isError?: boolean; content: Array<{ text: string }> };
    const text = r.content.map((c) => c.text).join("");
    let json: J = {};
    try {
      json = JSON.parse(text) as J;
    } catch {
      /* error text */
    }
    return { text, json, ms: Date.now() - t0, isError: r.isError === true };
  };
  try {
    if (!args.includes("--skip-before")) {
      let chars = 0;
      let ok = 0;
      const t0 = Date.now();
      for (const [line, re] of LIST) {
        const r = await call("get_menu", { venue_slug: venue, query: line, limit: 5 });
        chars += r.text.length;
        if (re.test(String(r.json.items?.[0]?.name ?? ""))) ok++;
      }
      console.log(`BEFORE (get_menu query per line, Wolt order): calls=${LIST.length} chars=${chars} correct_top=${ok}/${LIST.length} time=${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }

    const r = await call("resolve_list", { venue_slug: venue, lines: LIST.map(([l]) => l) });
    if (r.isError) throw new Error(r.text);
    let ok = 0;
    const misses: string[] = [];
    (r.json.lines as J[]).forEach((l, i) => {
      const top = String(l.candidates?.[0]?.name ?? "");
      if (LIST[i]![1].test(top)) ok++;
      else misses.push(`${l.line} -> ${top || "(none)"} [${l.status}]`);
    });
    console.log(`AFTER (resolve_list): calls=1 chars=${r.text.length} correct_top=${ok}/${LIST.length} time=${(r.ms / 1000).toFixed(1)}s summary=${JSON.stringify(r.json.summary)}`);
    for (const m of misses) console.log(`  miss: ${m}`);
    for (const l of r.json.lines as J[]) if (l.status !== "found") console.log(`  ${l.status}: ${l.line} -> ${(l.candidates ?? []).map((c: J) => c.name).join(" | ")}`);

    if (!args.includes("--skip-compare")) {
      const venues = [venue, "sklavenitis-ypsonas", "metro-express-agias-fylaxeos"];
      const c = await call("compare_venues", { venue_slugs: venues, lines: LIST.map(([l]) => l) });
      if (c.isError) console.log(`compare_venues ERROR: ${c.text.slice(0, 500)}`);
      else {
        console.log(`COMPARE (${venues.length} venues): calls=1 chars=${c.text.length} time=${(c.ms / 1000).toFixed(1)}s like_for_like_lines=${c.json.like_for_like_lines} cheapest=${c.json.cheapest_like_for_like}`);
        for (const v of c.json.venues as J[]) {
          if (args.includes("--picks")) for (const p of v.picks ?? []) console.log(`      ${p}`);
          console.log(`  ${v.venue_slug}: found ${v.found}/${LIST.length} subtotal ${v.subtotal} like-for-like ${v.like_for_like_subtotal} fee ${v.delivery_fee} min ${v.order_minimum} open ${v.open_now} next ${(v.next_slots ?? [])[0] ?? "-"} missing: ${(v.missing ?? []).join("; ")}`);
        }
      }
    }
  } finally {
    await client.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
