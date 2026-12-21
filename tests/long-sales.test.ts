import { test } from "node:test";
import assert from "node:assert/strict";
import { describeLongSale, longSale } from "../web/src/lib/long-sales.ts";
import type { WishSummary } from "../web/src/lib/types.ts";

const row = { wish_item_id: "i", since: "2026-11-11", earlier_cents: 20500 };
const now = Date.parse("2026-12-01T10:00:00Z");
const item = (p: Partial<WishSummary>) =>
  ({ best_price_cents: 12900, usual_cents: 12900, best_availability: "in_stock", purchased_at: null, ...p }) as WishSummary;

test("a long sale is told when the usual price has become the sale price", () => {
  const s = longSale(item({}), row, now)!;
  assert.deepEqual(s, { pct: 37, days: 20, earlierCents: 20500 });
  assert.match(describeLongSale(s).replace(/\s/g, " "), /^Pitkä ale: 37 % alle aiemman hinnan 205 €, kestänyt 20 päivää/);
});

test("not when the discount shows anyway, the price is back up, or it can't be bought", () => {
  assert.equal(longSale(item({ usual_cents: 20500 }), row, now), null);
  assert.equal(longSale(item({ best_price_cents: 19900 }), row, now), null);
  assert.equal(longSale(item({ best_availability: "out_of_stock" }), row, now), null);
  assert.equal(longSale(item({ purchased_at: "2026-11-30" }), row, now), null);
  assert.equal(longSale(item({}), undefined, now), null);
});
