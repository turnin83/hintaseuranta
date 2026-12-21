// Target price from what has really happened: the item's daily lowest prices of the last 90 days
// (SQL: item_daily_lows). Pure functions.
import { eur } from "../../../supabase/functions/_shared/rules.ts";

export type DailyLow = { day: string; cents: number };

export const TARGET_DAYS = 90;
/** Fewer days than this say too little. */
const MIN_DAYS = 14;
/** A target less than this under the usual price is no bargain. */
const WORTH = 0.97;

export type TargetSuggestion = { cents: number; daysHit: number; days: number; last: string };

/** Up to the next whole euro: 129,90 € -> 130 €, so that the price seen also hits the target. */
const roundUp = (cents: number) => Math.ceil(cents / 100) * 100;

function hits(lows: DailyLow[], cents: number): DailyLow[] {
  return lows.filter((l) => l.cents <= cents);
}

/**
 * A price reached on about one day in ten; if the item has been on sale more seldom, its lowest price.
 * null: too little history, or the price has hardly moved.
 */
export function suggestTarget(lows: DailyLow[], usualCents: number | null): TargetSuggestion | null {
  if (lows.length < MIN_DAYS || !usualCents) return null;
  const sorted = lows.map((l) => l.cents).sort((a, b) => a - b);
  const often = roundUp(sorted[Math.ceil(sorted.length / 10) - 1]);
  const cents = [often, roundUp(sorted[0])].find((c) => c <= usualCents * WORTH);
  if (cents == null) return null;
  const hit = hits(lows, cents);
  return { cents, daysHit: hit.length, days: lows.length, last: hit.map((l) => l.day).sort().at(-1)! };
}

/** What is wrong with a target, in words; null when it is fine or there is too little history. */
export function targetWarning(targetCents: number, lows: DailyLow[], usualCents: number | null): string | null {
  if (lows.length < MIN_DAYS) return null;
  if (hits(lows, targetCents).length === 0) {
    const min = Math.min(...lows.map((l) => l.cents));
    return `Tavoite ${eur(targetCents)} ei ole toteutunut kertaakaan (${lows.length} pv hintoja). Alin hinta on ollut ${eur(min)}.`;
  }
  if (usualCents && targetCents >= usualCents) return `Tavoite ${eur(targetCents)} ei ole alle tavallisen hinnan ${eur(usualCents)}.`;
  return null;
}

export function describeSuggestion(s: TargetSuggestion): string {
  const [, m, d] = s.last.split("-");
  return `Näin halpa ${s.daysHit}/${s.days} päivänä, viimeksi ${Number(d)}.${Number(m)}.`;
}
