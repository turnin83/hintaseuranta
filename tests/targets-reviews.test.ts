import { test } from "node:test";
import assert from "node:assert/strict";
import { type DailyLow, suggestTarget, targetWarning } from "../web/src/lib/targets.ts";
import { type PurchaseReview, reviewPurchase } from "../web/src/lib/purchase-review.ts";

const lows = (...groups: [number, number][]): DailyLow[] =>
  groups.flatMap(([n, cents]) => Array<number>(n).fill(cents))
    .map((cents, i) => ({ day: new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10), cents }));
const norm = (s: string | null | undefined) => s?.replace(/\s/g, " ");

test("suggests a price reached now and then, rounded up so that it can be hit", () => {
  const s = suggestTarget(lows([40, 17900], [8, 14990], [40, 17900], [1, 12900]), 17900)!;
  assert.equal(s.cents, 15000);
  assert.equal(s.daysHit, 9);
  assert.equal(s.days, 89);
});

test("a rare sale: the lowest price; a flat price or little history: nothing", () => {
  assert.equal(suggestTarget(lows([60, 17900], [2, 12990]), 17900)!.cents, 13000);
  assert.equal(suggestTarget(lows([60, 17900]), 17900), null);
  assert.equal(suggestTarget(lows([5, 17900], [5, 12900]), 17900), null);
});

test("warns of a target that was never reached or is no discount", () => {
  const l = lows([40, 189900], [3, 173434]);
  assert.match(norm(targetWarning(150000, l, 189900))!, /ei ole toteutunut kertaakaan.*1 734,34 €/);
  assert.equal(targetWarning(175000, l, 189900), null);
  assert.match(targetWarning(190000, l, 189900)!, /ei ole alle tavallisen/);
  assert.equal(targetWarning(1, lows([5, 100]), 100), null);
});

const at = "2026-11-11T10:00:00Z";
const now = Date.parse("2026-12-21T10:00:00Z");
const rev = (r: Partial<PurchaseReview>): PurchaseReview => ({
  purchase_id: 1, before_cents: null, before_ts: null, before_shop: null,
  after_cents: null, after_ts: null, after_shop: null, now_cents: null, ...r,
});

test("purchase review: best moment, cheaper later, cheaper earlier", () => {
  const best = rev({ before_cents: 3999, before_ts: at, after_cents: 3999, after_ts: at, now_cents: 8400 });
  assert.equal(norm(reviewPurchase(3999, at, best, now)?.text), "Halvin hetki, nyt 44,01 € kalliimpi");
  assert.match(reviewPurchase(3999, at, best, Date.parse(at) + 5 * 86_400_000)!.text, /^Halvin tähän asti/);
  assert.equal(
    norm(reviewPurchase(6699, at, rev({ after_cents: 6367, after_ts: "2026-11-29T10:00:00Z", after_shop: "multitronic.fi" }), now)?.text),
    "Halpeni 3,32 € 18 päivää myöhemmin (multitronic.fi)",
  );
  assert.equal(reviewPurchase(179900, at, rev({ before_cents: 173434, before_ts: "2026-10-31T10:00:00Z", after_cents: 183051, after_ts: at }), now)?.kind, "earlier");
  assert.equal(reviewPurchase(100, at, rev({}), now), null);
  assert.equal(reviewPurchase(100, at, undefined, now), null);
});
