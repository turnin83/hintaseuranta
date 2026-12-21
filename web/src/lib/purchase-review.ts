// Was it a good moment to buy? The price paid against the lowest price in the 90 days before and the 30 days
// after (SQL: purchase_reviews). Pure functions.
import { eur, meaningfulDrop } from "../../../supabase/functions/_shared/rules.ts";

export type PurchaseReview = {
  purchase_id: number;
  before_cents: number | null;
  before_ts: string | null;
  before_shop: string | null;
  after_cents: number | null;
  after_ts: string | null;
  after_shop: string | null;
  now_cents: number | null;
};

const DAY = 86_400_000;
export const REVIEW_DAYS = 30;

const days = (n: number) => (n === 1 ? "päivän" : `${n} päivää`);

export type Verdict = { kind: "best" | "later" | "earlier"; text: string };

/** One line per purchase; null while there are no prices to compare with. */
export function reviewPurchase(paidCents: number, purchasedAt: string, r: PurchaseReview | undefined, now = Date.now()): Verdict | null {
  if (!r || (r.before_cents == null && r.after_cents == null)) return null;
  const at = Date.parse(purchasedAt);
  const daysFrom = (ts: string) => Math.max(1, Math.round(Math.abs(Date.parse(ts) - at) / DAY));
  const shop = (s: string | null) => (s ? ` (${s})` : "");
  const later = r.after_cents != null && meaningfulDrop(paidCents, r.after_cents);
  const earlier = r.before_cents != null && meaningfulDrop(paidCents, r.before_cents);
  // Cheaper both before and after: tell the bigger difference.
  if (later && (!earlier || r.after_cents! <= r.before_cents!)) {
    return { kind: "later", text: `Halpeni ${eur(paidCents - r.after_cents!)} ${days(daysFrom(r.after_ts!))} myöhemmin${shop(r.after_shop)}` };
  }
  if (earlier) {
    return { kind: "earlier", text: `Oli ${eur(paidCents - r.before_cents!)} halvempi ${days(daysFrom(r.before_ts!))} aiemmin${shop(r.before_shop)}` };
  }
  const dearer = r.now_cents != null && meaningfulDrop(r.now_cents, paidCents) ? `, nyt ${eur(r.now_cents - paidCents)} kalliimpi` : "";
  const done = r.after_cents != null && now - at >= REVIEW_DAYS * DAY;
  return { kind: "best", text: `${done ? "Halvin hetki" : "Halvin tähän asti"}${dearer}` };
}
