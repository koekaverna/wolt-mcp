import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lineKey, linesFromServerBasket, resolveSelections, toBasketItemLine, toMenuItemLine } from "../basket.js";
import { parseMenu } from "../format.js";
import { WoltService, parsePaymentTree } from "../service.js";

// Trimmed from a real assortment response (docs/wolt-api.md section 6).
const assortment = {
  categories: [{ id: "c1", name: "Pizza", slug: "pizza", item_ids: ["i1"], subcategories: [] }],
  items: [
    {
      id: "i1",
      name: "Margherita",
      price: 1690,
      disabled_info: null,
      options: [
        { id: "ref1", option_id: "base", name: "Base", prerequisite_values: [], multi_choice_config: { total_range: { min: 1, max: 1 }, max_single_selections: 1, free_selections: 0 } },
        { id: "ref2", option_id: "extras", name: "Extras", prerequisite_values: [], multi_choice_config: { total_range: { min: 0, max: 3 }, max_single_selections: 2, free_selections: 0 } },
      ],
    },
  ],
  options: [
    { id: "base", name: "Base", type: "choice", default_value: "normal", values: [{ id: "normal", name: "Normal", price: 0 }, { id: "gf", name: "Gluten-free", price: 400 }] },
    { id: "extras", name: "Extras", type: "multi_choice", values: [{ id: "olives", name: "Olives", price: 150 }, { id: "ham", name: "Ham", price: 250 }] },
  ],
};

describe("basket option resolution", () => {
  const menu = parseMenu(assortment);
  const item = menu.items.get("i1")!;

  it("fills required defaults and prices options", () => {
    const r = resolveSelections(item, [{ option_id: "extras", value_id: "olives", count: 2 }]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.unitPrice, 1690 + 300);
    assert.deepEqual(r.options, [
      { id: "base", values: [{ id: "normal", count: 1 }] },
      { id: "extras", values: [{ id: "olives", count: 2 }] },
    ]);
  });

  it("rejects unknown values and over-limit counts", () => {
    assert.ok(resolveSelections(item, [{ option_id: "base", value_id: "nope" }]).errors.length > 0);
    assert.ok(resolveSelections(item, [{ option_id: "extras", value_id: "ham", count: 3 }]).errors.length > 0);
  });

  it("line keys ignore value order", () => {
    const a = lineKey("i1", [{ id: "extras", values: [{ id: "ham", count: 1 }, { id: "olives", count: 1 }] }]);
    const b = lineKey("i1", [{ id: "extras", values: [{ id: "olives", count: 1 }, { id: "ham", count: 1 }] }]);
    assert.equal(a, b);
  });

  it("maps option reference ids from the server basket to option ids", () => {
    const [line] = linesFromServerBasket({ id: "b1", items: [{ id: "i1", count: 1, price: 2090, options: [{ id: "ref1", values: [{ id: "gf", count: 1 }] }] }] }, menu);
    assert.deepEqual(line!.options, [{ id: "base", values: [{ id: "gf", count: 1 }] }]);
    const added = resolveSelections(item, [{ option_id: "base", value_id: "gf" }]);
    assert.equal(lineKey("i1", line!.options), lineKey("i1", added.options));
    assert.equal(toBasketItemLine(line!, menu).price, 2090);
  });

  it("accepts an option reference id in selections", () => {
    const r = resolveSelections(item, [{ option_id: "ref1", value_id: "gf" }]);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.options, [{ id: "base", values: [{ id: "gf", count: 1 }] }]);
  });

  it("parses server basket lines; price is the LINE total", () => {
    const lines = linesFromServerBasket({
      id: "b1",
      customer_comment: null,
      items: [
        { id: "i1", name: "Margherita", count: 2, price: 4180, options: [{ id: "base", values: [{ id: "gf", count: 1, price: 400 }] }], substitution_settings: { is_allowed: true, comment: null }, weighted_item_info: null },
        { junk: true },
      ],
    });
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.unit_price, 2090);
    assert.deepEqual(lines[0]!.options, [{ id: "base", values: [{ id: "gf", count: 1 }] }]);
  });

  it("builds the observed basket POST line (line total, value prices, substitution default)", () => {
    const line = { item_id: "i1", count: 2, options: [{ id: "base", values: [{ id: "gf", count: 1 }] }] };
    assert.deepEqual(toBasketItemLine(line, menu), {
      id: "i1",
      count: 2,
      name: "Margherita",
      price: (1690 + 400) * 2,
      options: [{ id: "ref1", values: [{ id: "gf", count: 1, price: 400 }] }],
      substitution_settings: { is_allowed: true },
    });
  });

  it("builds the observed checkout menu_items line (base_price unit, end_amount total)", () => {
    const line = { item_id: "i1", count: 2, options: [{ id: "base", values: [{ id: "normal", count: 1 }] }] };
    const m = toMenuItemLine(line, menu);
    assert.equal(m.base_price, 1690);
    assert.equal(m.end_amount, 3380);
    assert.equal(m.category_id, "c1");
    assert.deepEqual(m.options, [{ id: "ref1", values: [{ id: "normal", count: 1, price: 0 }] }]);
    assert.ok(!("venue_id" in m));
  });
});

describe("observed authenticated response shapes", () => {
  it("addresses: {results:[...]} with plain id and user_coordinates first", () => {
    const resp = {
      results: [
        {
          id: "0123456789abcdef01234567",
          alias: "Home",
          label_type: "home",
          location: {
            address: "Street 1",
            city: "Nicosia",
            country: "CYP",
            google_place_coordinates: { type: "Point", coordinates: [33.1, 35.1] },
            user_coordinates: { type: "Point", coordinates: [33.2, 35.2] },
          },
        },
      ],
    };
    const list = WoltService.addressList(resp)!;
    assert.equal(list.length, 1);
    assert.equal(WoltService.addressId(list[0]), "0123456789abcdef01234567");
    assert.deepEqual(WoltService.addressCoords(list[0]), { lat: 35.2, lon: 33.2 });
    assert.equal(WoltService.addressList([{ id: "x" }]), undefined, "bare list is not the observed shape");
  });

  it("payment tree: card id for saved cards, type for wallets", () => {
    const tree = {
      root_element: {
        type: "list",
        children: [
          {
            type: "group",
            title: "Credit and debit cards",
            children: [
              { type: "payment-method", method: { type: "card", id: "c".repeat(32), masked_number: "**** 4242", expiry: "12/29", scheme: "visa" }, is_selected: false, is_enabled: true, is_default: false },
              { type: "button", title: "Add new card" },
            ],
          },
          {
            type: "group",
            title: "Other methods",
            children: [
              { type: "payment-method", method: { type: "revolutpay" }, is_selected: true, is_enabled: true, is_default: true },
              { type: "payment-method", method: { type: "cash" }, is_selected: false, is_enabled: false },
            ],
          },
        ],
      },
    };
    const ms = parsePaymentTree(tree);
    assert.deepEqual(
      ms.map((m) => [m.selectable_id, m.type, m.method_id, m.is_selected]),
      [
        ["c".repeat(32), "card", "c".repeat(32), false],
        ["revolutpay", "revolutpay", undefined, true],
        ["cash", "cash", undefined, false],
      ],
    );
    assert.equal(ms[0]!.label, "visa **** 4242 exp 12/29");
  });
});
