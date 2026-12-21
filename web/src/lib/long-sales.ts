// Long sales (SQL: long_sales): the price has been low for so long that it has become the "usual price".
// Only tells what has happened; never a reason to recommend buying. Pure functions.
import type { WishSummary } from "./types.ts";
import { eur } from "../../../supabase/functions/_shared/rules.ts";

export type LongSaleRow = { wish_item_id: string; since: string; earlier_cents: number };
export type LongSale = { pct: number; days: number; earlierCents: number };

/** The item's long sale at its best price now; null when over, or when the usual discount already shows it. */
export function longSale(i: WishSummary, row: LongSaleRow | undefined, now = Date.now()): LongSale | null {
  const p = i.best_price_cents;
  if (!row || p == null || i.best_availability === "out_of_stock" || i.purchased_at) return null;
  const pct = Math.round((1 - p / row.earlier_cents) * 100);
  const shown = i.usual_cents ? Math.round((1 - p / i.usual_cents) * 100) : 0;
  if (pct < 10 || pct - shown < 5) return null;
  return { pct, days: Math.floor((now - Date.parse(row.since)) / 86_400_000), earlierCents: row.earlier_cents };
}

export function describeLongSale(s: LongSale): string {
  return `Pitkä ale: ${s.pct} % alle aiemman hinnan ${eur(s.earlierCents)}, kestänyt ${s.days} päivää. Voi olla myös uusi hintataso.`;
}
