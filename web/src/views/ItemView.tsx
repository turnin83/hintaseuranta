import { useEffect, useMemo, useState } from "preact/hooks";
import { invoke, supabase } from "../lib/supabase.ts";
import type { AlertEvent, ProductLink, Series, WishSummary } from "../lib/types.ts";
import { AVAILABILITY, PRIORITY, ago, centsToInput, eur, hostOf, parseEurInput } from "../lib/format.ts";
import { asBought, type PurchaseRow, qtyOf, qtyPrefix, savingsOf, spentOf } from "../lib/purchases.ts";
import { loadReviews } from "../lib/purchase-log.ts";
import { type PurchaseReview, reviewPurchase } from "../lib/purchase-review.ts";
import { type DailyLow, describeSuggestion, suggestTarget, TARGET_DAYS, targetWarning } from "../lib/targets.ts";
import { describeLongSale, longSale, type LongSaleRow } from "../lib/long-sales.ts";
import { go } from "../lib/router.ts";
import { dataVersion, refreshUnread, toast } from "../lib/store.ts";
import { TopBar } from "../components/chrome.tsx";
import { PriceChart, type ChartPoint, type ChartSeries } from "../components/PriceChart.tsx";
import { IconAlert, IconExternal, IconPlus, IconRefresh } from "../components/icons.tsx";
import { TagInput } from "../components/TagInput.tsx";
import { FindOffers } from "../components/FindOffers.tsx";
import { setPendingDirectLink, startHintaopasHunt, takeSuggestHintaFi } from "../lib/direct-links.ts";
import { assessDeal, priceMismatch } from "../lib/deals.ts";
import { moveToTrash } from "../lib/trash.ts";
import { sellerKey, sellerMatchesShop } from "@shared/search.ts";
import { AlertEntry } from "../components/AlertEntry.tsx";
import { linkMismatches } from "../lib/same-product.ts";
import { addSkipped, readSkipped } from "../lib/skips.ts";
import type { Shop } from "../lib/types.ts";
import { AFTER_PURCHASE_DAYS, claimCheck, describeClaim, diffRules, mergeRules, type Rules } from "@shared/rules.ts";
import { RulesForm, rulesSummary } from "../components/RulesForm.tsx";
import { fiDay, type LowPoint, lowestBetween, PRICE_ROW_COLS, type PriceRow } from "../lib/history.ts";

const DAY = 86_400_000;
const HINTAOPAS = "hintaopas.fi";

const RANGES = [
  { key: "30", label: "30 pv", days: 30 },
  { key: "90", label: "90 pv", days: 90 },
  { key: "all", label: "Kaikki", days: null },
] as const;
const MAX_SERIES = 8; // categorical palette size; never generate a 9th hue

export function ItemView({ id }: { id: string }) {
  const [item, setItem] = useState<WishSummary | null>(null);
  const [links, setLinks] = useState<ProductLink[]>([]);
  const [series, setSeries] = useState<Series[]>([]);
  const [shops, setShops] = useState<Shop[]>([]);
  const [household, setHousehold] = useState<{ id: string; muted_sellers: string[] } | null>(null);
  const [points, setPoints] = useState<ChartPoint[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [lowest, setLowest] = useState<LowPoint | null>(null);
  const [lows, setLows] = useState<DailyLow[]>([]);
  const [longRow, setLongRow] = useState<LongSaleRow | undefined>();
  const [suggestHintaFi] = useState(() => takeSuggestHintaFi(id));
  const [range, setRange] = useState<(typeof RANGES)[number]["key"]>("30");
  const [missing, setMissing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);

  useEffect(() => {
    (async () => {
      const [it, ls, se, al] = await Promise.all([
        supabase.from("v_wish_summary").select("*").eq("id", id).maybeSingle(),
        supabase.from("product_links").select("*, shops(domain, name, strategy)").eq("wish_item_id", id).order("created_at"),
        supabase.from("v_series").select("*").eq("wish_item_id", id).eq("tracked", true),
        supabase.from("v_alerts").select("*").eq("wish_item_id", id).order("ts", { ascending: false }).limit(10),
      ]);
      if (!it.data) {
        setMissing(true);
        return;
      }
      setItem(it.data as WishSummary);
      setLinks((ls.data ?? []) as ProductLink[]);
      setSeries((se.data ?? []) as Series[]);
      supabase.from("shops").select("*").then(({ data }) => setShops((data ?? []) as Shop[]));
      supabase.from("households").select("id, muted_sellers").maybeSingle().then(({ data }) => setHousehold(data));
      setAlerts((al.data ?? []) as AlertEvent[]);
      if ((al.data ?? []).some((a) => !a.read)) {
        await supabase.rpc("mark_alerts_read", { p_wish_item: id });
        refreshUnread();
      }
    })();
  }, [id, version, dataVersion.value]);

  // Stable series order (link creation order, then seller) -> stable colors across range changes.
  const orderedSeries = useMemo(() => {
    const linkOrder = new Map(links.map((l, i) => [l.id, i]));
    return [...series].sort((a, b) =>
      (linkOrder.get(a.product_link_id) ?? 0) - (linkOrder.get(b.product_link_id) ?? 0) ||
      a.seller_name.localeCompare(b.seller_name, "fi")
    );
  }, [series, links]);

  const hasHistory = (item?.history_days ?? 0) > 0;
  const chartSeries: ChartSeries[] = useMemo(
    () => [
      ...orderedSeries.slice(0, MAX_SERIES).map((s, i) => ({
        key: `${s.product_link_id}|${s.seller}`,
        label: s.seller_name,
        colorVar: `--s${i + 1}`,
      })),
      // Market low before tracking began (hintaopas.fi), in a neutral ink.
      ...(hasHistory
        ? links.filter((l) => l.shops?.domain === HINTAOPAS).map((l) => ({
          key: `${l.id}|#history`,
          label: "Hintahistoria (hintaopas)",
          colorVar: "--text-3",
        }))
        : []),
    ],
    [orderedSeries, links, hasHistory],
  );

  // Where and when the all-time low was (incl. price history from before tracking).
  useEffect(() => {
    if (links.length === 0) return setLowest(null);
    supabase.from("price_observations").select(PRICE_ROW_COLS).in("product_link_id", links.map((l) => l.id))
      .order("price_cents").order("ts", { ascending: false }).limit(1)
      .then(({ data }) => {
        const rows = (data ?? []) as PriceRow[];
        const l = rows[0] ? links.find((x) => x.id === rows[0].product_link_id) : undefined;
        setLowest(lowestBetween(rows, 0, Date.now() + DAY, (r) => r.seller || l?.shops?.name || l?.shops?.domain || null));
      });
  }, [links]);

  // Daily lowest prices for the target suggestion.
  useEffect(() => {
    if (links.length === 0) return setLows([]);
    supabase.rpc("long_sales", { p_item: id }).then(({ data }) => setLongRow(((data ?? []) as LongSaleRow[])[0]));
    const now = Date.now();
    supabase.rpc("item_daily_lows", {
      p_item: id,
      p_from: new Date(now - TARGET_DAYS * DAY).toISOString(),
      p_to: new Date(now + DAY).toISOString(),
    }).then(({ data }) => setLows((data ?? []) as DailyLow[]));
  }, [links]);

  useEffect(() => {
    if (links.length === 0) {
      setPoints([]);
      return;
    }
    const days = RANGES.find((r) => r.key === range)!.days;
    supabase.rpc("item_chart_points", { p_item: id, p_days: days }).then(({ data }) => setPoints((data ?? []) as ChartPoint[]));
  }, [links, range]);

  if (missing) {
    return (
      <div class="page stack">
        <TopBar title="Ei löytynyt" parent="#/" />
        <p class="muted">Toiveasiaa ei löytynyt. Se on ehkä poistettu.</p>
      </div>
    );
  }
  if (!item) return <div class="page"><TopBar title="" parent="#/" /><div class="skeleton" /></div>;

  const eans = [...new Set(links.map((l) => l.ean).filter(Boolean))];
  // Links that look like another product (size, capacity, colour, EAN); "Sama tuote" dismisses one.
  const skipped = readSkipped();
  const wrongLinks = new Map([...linkMismatches(item.name, links)].filter(([lid]) => !skipped.has(`same|${lid}`)));
  const wrongText = [...wrongLinks].map(([lid, why]) => {
    const l = links.find((x) => x.id === lid);
    return `${l?.shops?.name ?? (l ? hostOf(l.url) : "")}: ${why.join(", ")}`;
  });
  const activeLinks = links.filter((l) => l.active);
  const deal = assessDeal(item, series.reduce((n, s) => n + s.obs_count, 0));
  const long = longSale(item, longRow);
  const failingLinks = activeLinks.filter((l) => l.last_status && l.last_status !== "ok").length;
  const colorOf = new Map(chartSeries.map((s) => [s.key, s.colorVar]));
  const linkById = new Map(links.map((l) => [l.id, l]));
  // Shops whose own pages gave no price (bot protection or no product data): a direct link is pointless.
  const noDirect = (seller: string) =>
    shops.some((sh) =>
      sh.strategy !== "aggregator" && sellerMatchesShop(seller, sh) &&
      (sh.strategy === "blocked" || (!sh.last_ok_at && sh.last_probe != null && !sh.last_probe.source))
    );
  // A price older than 36 h is not current (seller gone from the comparison page, shop page gives no price).
  const isStale = (s: Series) => Date.now() - Date.parse(s.ts) > 36 * 3_600_000;
  const muted = household?.muted_sellers ?? [];
  const isMuted = (name: string) => muted.some((m) => sellerKey(m) === sellerKey(name) || sellerMatchesShop(name, { domain: m, name: m }));
  const toggleMute = async (name: string) => {
    if (!household) return;
    const next = isMuted(name)
      ? muted.filter((m) => !(sellerKey(m) === sellerKey(name) || sellerMatchesShop(name, { domain: m, name: m })))
      : [...muted, name];
    const { error } = await supabase.from("households").update({ muted_sellers: next }).eq("id", household.id);
    if (error) return toast(error.message);
    setHousehold({ ...household, muted_sellers: next });
    toast(next.length > muted.length ? `${name}: ei hälytyksiä tästä kaupasta` : `${name}: hälytykset taas käytössä`);
  };
  const staleReason = (s: Series) => {
    const l = linkById.get(s.product_link_id);
    if (s.seller) return `ei enää listalla: ${l?.shops?.name ?? s.domain}`;
    return l?.last_status && l.last_status !== "ok" ? "kaupan sivu ei anna hintaa" : "ei päivittynyt";
  };
  const tableSeries = [...orderedSeries].sort((a, b) => Number(isStale(a)) - Number(isStale(b)));
  // Cheapest current offer (fresh, not out of stock, from a known shop) gets the "Halvin nyt" mark.
  // A comparison page's anonymous lowest price can't be bought as such, so it never wins.
  const fresh = orderedSeries.filter(
    (s) =>
      s.link_active &&
      s.availability !== "out_of_stock" &&
      !isStale(s) &&
      !(s.shop_strategy === "aggregator" && !s.seller),
  );
  const cheapestKey = fresh.length
    ? (() => {
      const c = fresh.reduce((a, b) => (b.price_cents < a.price_cents ? b : a));
      return `${c.product_link_id}|${c.seller}`;
    })()
    : null;

  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = await invoke<{ ok: number; fail: number; alerts: number }>("fetch-prices", { wish_item_id: id });
      toast(`Päivitetty: ${r.ok ?? 0} onnistui${r.fail ? `, ${r.fail} epäonnistui` : ""}${r.alerts ? `, ${r.alerts} hälytystä` : ""}`);
      reload();
    } catch (e) {
      toast(`Päivitys epäonnistui: ${(e as Error).message}`);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div class="page stack-lg">
      <div>
        <TopBar title={item.name} parent="#/">
          <button class="icon-btn" onClick={refresh} disabled={refreshing} aria-label="Päivitä hinnat nyt">
            <IconRefresh class={refreshing ? "spin" : ""} />
          </button>
        </TopBar>

        {item.tags.length > 0 && <p class="item-tags" style="margin-top:-4px">{item.tags.join(" · ")}</p>}
        <section class="hero" aria-label="Paras hinta nyt">
          {item.best_price_cents != null ? (
            <>
              <span class="big num">{eur(item.best_price_cents)}</span>
              <span class="muted">
                {item.best_seller} · {AVAILABILITY[item.best_availability ?? "unknown"]} · {ago(item.best_ts)}
              </span>
              {deal.recommendation && (
                <p class={`reco reco-${deal.recommendation}`} style="margin-top:6px">
                  <strong>{deal.recommendation === "buy" ? (deal.tier === "must" ? "Pakko ostaa" : "Ostosuositus") : "Harkitse"}:</strong>{" "}
                  {deal.reasons.join(", ")}{deal.lowConfidence ? " (vähän historiaa)" : ""}
                </p>
              )}
              {long && <p class="meta num" style="margin-top:6px">{describeLongSale(long)}</p>}
              {deal.warnings.map((w) => (
                <p class="claim-warn" key={w}><IconAlert width={16} height={16} /><span>{w}</span></p>
              ))}
              {wrongLinks.size > 0 && (
                <p class="claim-warn">
                  <IconAlert width={16} height={16} />
                  <span>
                    Linkki voi olla eri tuote ({wrongText.join("; ")}). Sen hinnat ovat mukana alimmassa ja tavallisessa
                    hinnassa. Tarkista Linkit-kohdasta.
                  </span>
                </p>
              )}
            </>
          ) : (
            <span class="muted">{links.length ? "Ei hintatietoa vielä." : "Lisää ensimmäinen linkki, niin hinnan seuranta alkaa."}</span>
          )}
        </section>

        <dl class="facts">
          <div>
            <dt>Alin koskaan</dt>
            <dd class="num">{item.min_all_cents != null ? eur(item.min_all_cents) : "–"}</dd>
            {lowest && lowest.cents === item.min_all_cents && (
              <dd class="meta">{fiDay(lowest.ts)}{lowest.where ? ` · ${lowest.where}` : ""}</dd>
            )}
          </div>
          <div>
            <dt>Tavallinen hinta</dt>
            <dd class="num">{item.usual_cents != null ? eur(item.usual_cents) : "–"}</dd>
          </div>
          <div>
            <dt>Tavoite</dt>
            <dd class="num">{item.target_price_cents != null ? eur(item.target_price_cents) : "–"}</dd>
          </div>
        </dl>
        {!item.purchased_at && <TargetHint item={item} lows={lows} onSaved={reload} />}
      </div>

      {links.length > 0 && (hasHistory ? (
        <p class="meta">Mukana hintahistoria hintaoppaasta {item.history_days} päivältä ennen seurannan alkua.</p>
      ) : !links.some((l) => l.shops?.domain === HINTAOPAS) && (
        <p class="meta">
          Ei hintahistoriaa ennen seurannan alkua.{" "}
          <a
            href="https://hintaopas.fi/"
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => {
              // Name to the clipboard for hintaopas' search; the copied product link is read back on return.
              setPendingDirectLink(id, "");
              startHintaopasHunt(id, item.name);
              toast("Tuotteen nimi kopioitu: liitä se hintaoppaan hakuun");
              setTimeout(() => go(`#/add?item=${id}`), 300);
            }}
          >Hae hintaoppaasta</a>
        </p>
      ))}
      {suggestHintaFi && <FindOffers auto itemId={id} itemEans={eans as string[]} onAdded={reload} />}
      {links.filter(isMovedHintaFi).map((l) => <HintaFiRepair key={l.id} itemId={id} link={l} onDone={reload} />)}

      <PurchasePanel item={item} onSaved={reload} />

      <section class="section" aria-labelledby="h-history">
        <div class="section-head">
          <h2 id="h-history">Hintahistoria</h2>
          <div class="seg" role="group" aria-label="Aikaväli">
            {RANGES.map((r) => (
              <button key={r.key} aria-pressed={range === r.key} onClick={() => setRange(r.key)}>{r.label}</button>
            ))}
          </div>
        </div>
        <PriceChart series={chartSeries} points={points} targetCents={item.target_price_cents} />
        {orderedSeries.length > MAX_SERIES && (
          <p class="meta">Kaaviossa näkyy {MAX_SERIES} ensimmäistä kauppaa. Kaikki hinnat ovat alla.</p>
        )}
        {orderedSeries.length > 0 && (
          <div class="series" role="table" aria-label="Kauppakohtaiset hinnat">
            {tableSeries.map((s) => {
              const key = `${s.product_link_id}|${s.seller}`;
              const stale = isStale(s);
              const color = colorOf.get(key);
              const link = linkById.get(s.product_link_id);
              const viaComparison = Boolean(s.seller);
              const siteName = link?.shops?.name ?? s.domain;
              // A comparison page that only tells its lowest price, not the shop.
              const anonLow = s.shop_strategy === "aggregator" && !s.seller;
              const claim = stale ? null : claimCheck(s.price_cents, s.lowest_30d_cents, s.own_low_30d_cents);
              const mutedRow = !anonLow && isMuted(s.seller_name);
              const mismatch = stale || viaComparison ? null : priceMismatch(s.price_cents, s.ts, link?.xcheck);
              return (
                <div class={`series-row${stale ? " stale" : ""}`} role="row" key={key}>
                  <span class="swatch" style={{ background: color ? `var(${color})` : "var(--line)" }} aria-hidden="true" />
                  <div class="who" role="cell">
                    <div class="who-name">
                      <strong>{anonLow ? `${siteName}: alin hinta` : s.seller_name}</strong>
                      {key === cheapestKey && <span class="chip good">Halvin nyt</span>}
                      {mutedRow && <span class="chip neutral">ei hälytyksiä</span>}
                    </div>
                    {stale ? (
                      <span class="meta">Vanha hinta ({ago(s.ts)}) · {staleReason(s)}</span>
                    ) : (
                      <span class="meta">
                        {s.availability !== "unknown" ? `${AVAILABILITY[s.availability]} · ` : ""}alin {eur(s.min_all)} · {ago(s.ts)}
                        {viaComparison ? ` · via ${s.domain}` : ""}
                        {anonLow ? " · kauppa ei tiedossa, ei hälytyksiä" : ""}
                      </span>
                    )}
                    {claim && claim.kind !== "ok" && (
                      <p class="claim-warn"><IconAlert width={16} height={16} /><span>{describeClaim(claim)}</span></p>
                    )}
                    {claim?.kind === "ok" && <span class="meta">{describeClaim(claim)}</span>}
                    {wrongLinks.has(s.product_link_id) && (
                      <p class="claim-warn">
                        <IconAlert width={16} height={16} />
                        <span>Eri tuote? {wrongLinks.get(s.product_link_id)!.join(", ")}</span>
                      </p>
                    )}
                    {mismatch && (
                      <p class="claim-warn">
                        <IconAlert width={16} height={16} />
                        <span class="num">{mismatch.via} näyttää tälle kaupalle {eur(mismatch.cents)} ({ago(mismatch.ts)}). Tarkista hinta kaupan sivulta.</span>
                      </p>
                    )}
                    {!claim && !stale && s.lowest_30d_cents != null && s.lowest_30d_cents > s.price_cents && (
                      <span class="meta num">Kaupan ennen-hinta {eur(s.lowest_30d_cents)} · omaa seurantaa alle viikko, ei vielä arvioitu</span>
                    )}
                  </div>
                  <div class="val" role="cell">
                    <strong class="num">{eur(s.price_cents)}</strong>
                    {s.shipping_cents != null && (
                      <div class="meta num">{s.shipping_cents === 0 ? "ilmainen toimitus" : `toimitettuna ${eur(s.price_cents + s.shipping_cents)}`}</div>
                    )}
                  </div>
                  <div class="series-actions">
                    <a class="btn small" href={s.url} target="_blank" rel="noopener noreferrer">
                      <IconExternal /> {viaComparison ? `Avaa ${siteName}` : `Avaa ${s.seller_name}`}
                    </a>
                    {viaComparison && noDirect(s.seller) && (
                      <span class="meta" style="align-self:center">Kaupan sivulta ei saa hintaa, haetaan vertailusivulta</span>
                    )}
                    {viaComparison && !noDirect(s.seller) && (
                      <a
                        class="btn small"
                        href={s.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => {
                          // Open the comparison page (user taps the shop there) and wait for the link in the add view.
                          setPendingDirectLink(id, s.seller);
                          setTimeout(() => go(`#/add?item=${id}&seller=${encodeURIComponent(s.seller)}`), 300);
                        }}
                      >
                        Lisää suora linkki
                      </a>
                    )}
                    {!anonLow && household && (
                      <button class="btn small ghost" onClick={() => toggleMute(s.seller_name)}>
                        {mutedRow ? "Hälytä taas" : "Älä hälytä"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {alerts.length > 0 && (
        <section class="section" aria-labelledby="h-alerts">
          <h2 id="h-alerts">Hälytykset</h2>
          <div class="stack-sm">
            {alerts.map((a) => (
              <div key={a.id} class={`alert-row ${a.read ? "read" : "unread"}`}>
                <span class="dot" aria-hidden="true" />
                <AlertEntry alert={a} />
              </div>
            ))}
          </div>
        </section>
      )}

      <div>
        <EditPanel lows={lows} item={item} onSaved={reload} />
        <RulesPanel item={item} onSaved={reload} />
        <details class="panel" open={links.length === 0 || wrongLinks.size > 0}>
          <summary>
            Linkit
            <span class="summary-meta">
              {activeLinks.length}{failingLinks > 0 ? ` · ${failingLinks} ongelma` : ""}{wrongLinks.size > 0 ? ` · ${wrongLinks.size} eri tuote?` : eans.length > 1 ? " · eri EAN" : ""}
            </span>
          </summary>
          <div class="stack">
            {eans.length > 1 && wrongLinks.size === 0 && (
              <div class="notice warn">
                <strong>Linkeillä on eri EAN-koodit</strong> ({eans.join(", ")}). Tarkista, että kaikki linkit ovat samaa mallia.
              </div>
            )}
            <div class="actions">
              <a class="btn" href={`#/add?item=${id}`}><IconPlus /> Lisää linkki</a>
            </div>
            {links.length === 0 && <p class="muted">Ei linkkejä.</p>}
            <div>
              {links.map((l) => <LinkRow key={l.id} link={l} why={wrongLinks.get(l.id)} onChange={reload} />)}
            </div>
            {links.length > 0 && <FindOffers itemId={id} itemEans={eans as string[]} onAdded={reload} />}
          </div>
        </details>
      </div>
    </div>
  );
}

const STATUS: Record<string, [string, string]> = {
  ok: ["good", "Toimii"],
  error: ["bad", "Virhe"],
  blocked: ["bad", "Estetty"],
  no_data: ["warn", "Ei hintaa"],
};

function LinkRow({ link: l, why, onChange }: { link: ProductLink; why?: string[]; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [sellers, setSellers] = useState((l.sellers ?? []).join(", "));
  const isAggregator = l.shops?.strategy === "aggregator";
  const [cls, label] = l.last_status ? STATUS[l.last_status] : ["neutral", "Odottaa hakua"];

  const act = async (fn: () => PromiseLike<{ error: { message: string } | null }>, ok: string) => {
    setBusy(true);
    const { error } = await fn();
    setBusy(false);
    if (error) toast(error.message);
    else {
      toast(ok);
      onChange();
    }
  };

  return (
    <div class="link-row">
      <div class="row" style="align-items:flex-start">
        <div style="min-width:0">
          <strong>{l.shops?.name ?? hostOf(l.url)}{isAggregator ? " · vertailusivu" : ""}</strong>
          <div class="url">{l.model_name ?? l.url}</div>
        </div>
        <span class={`chip ${cls}`} style="flex:none">{label}</span>
      </div>
      <p class="meta">
        Haettu {ago(l.last_fetched_at)}{l.ean ? ` · EAN ${l.ean}` : ""}{l.active ? "" : " · pois käytöstä"}
      </p>
      {l.last_error && l.last_status !== "ok" && <p class="meta">{l.last_error}</p>}
      {why && (
        <div class="notice warn stack-sm">
          <span>
            <strong>Eri tuote?</strong> {why.join(", ")}. Väärän tuotteen hinnat vääristävät alinta ja tavallista hintaa:
            poista linkki (hinnat poistuvat sen mukana), tai kuittaa, jos tuote on sama.
          </span>
          <div class="actions">
            <button class="btn small ghost" onClick={() => { addSkipped(`same|${l.id}`); onChange(); }}>Sama tuote</button>
          </div>
        </div>
      )}
      {isAggregator && (
        <p class="meta">
          Yksi haku tältä sivulta tallentaa {l.sellers?.length ? `${l.sellers.length} kaupan hinnat: ${l.sellers.join(", ")}` : "kaikkien sivulla olevien kauppojen hinnat"}.
        </p>
      )}
      {isAggregator && (
        <label class="field">
          <span>Tallennettavat kaupat</span>
          <input
            value={sellers}
            placeholder="Kaikki kaupat"
            onChange={(e) => setSellers((e.target as HTMLInputElement).value)}
            onBlur={() => {
              const list = sellers.split(",").map((s) => s.trim()).filter(Boolean);
              if (list.join(",") === (l.sellers ?? []).join(",")) return;
              act(() => supabase.from("product_links").update({ sellers: list.length ? list : null }).eq("id", l.id), "Kauppavalinta tallennettu");
            }}
          />
          <span class="hint">Pilkulla eroteltuna, esim. Gigantti. Tyhjä = kaikki vertailusivun kaupat.</span>
        </label>
      )}
      <div class="actions">
        <a class="btn" href={l.url} target="_blank" rel="noopener noreferrer"><IconExternal /> Avaa</a>
        <button class="btn" disabled={busy} onClick={() => act(() => supabase.from("product_links").update({ active: !l.active }).eq("id", l.id), l.active ? "Linkki poistettu käytöstä" : "Linkki otettu käyttöön")}>
          {l.active ? "Poista käytöstä" : "Ota käyttöön"}
        </button>
        <button class="btn danger" disabled={busy} onClick={() => {
          if (confirm("Poistetaanko linkki ja sen hintahistoria?")) {
            act(() => supabase.from("product_links").delete().eq("id", l.id), "Linkki poistettu");
          }
        }}>Poista</button>
      </div>
    </div>
  );
}

/** Under the target: a price that has really been reached, one tap to take it, and a warning of a hopeless target. */
function TargetHint({ item, lows, onSaved }: { item: WishSummary; lows: DailyLow[]; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const target = item.target_price_cents;
  const warning = target != null ? targetWarning(target, lows, item.usual_cents) : null;
  const s = suggestTarget(lows, item.usual_cents);
  // A working target of the user's own is left in peace.
  if (target != null && !warning) return null;
  if (!warning && !s) return null;
  const take = async () => {
    setBusy(true);
    const { error } = await supabase.from("wish_items").update({ target_price_cents: s!.cents }).eq("id", item.id);
    setBusy(false);
    if (error) return toast(error.message);
    toast(`Tavoite on nyt ${eur(s!.cents)}`);
    onSaved();
  };
  return (
    <div class="stack-sm target-hint">
      {warning && <p class="claim-warn"><IconAlert width={16} height={16} /><span class="num">{warning}</span></p>}
      {s && (
        <>
          <p class="meta num">Ehdotus tavoitteeksi {eur(s.cents)}. {describeSuggestion(s)}</p>
          <button class="btn small" style="align-self:flex-start" disabled={busy} onClick={take}>Aseta tavoitteeksi {eur(s.cents)}</button>
        </>
      )}
    </div>
  );
}

function EditPanel({ item, lows, onSaved }: { item: WishSummary; lows: DailyLow[]; onSaved: () => void }) {
  const [name, setName] = useState(item.name);
  const [tags, setTags] = useState<string[]>(item.tags);
  const [target, setTarget] = useState(centsToInput(item.target_price_cents));
  const [priority, setPriority] = useState(item.priority);
  const [notes, setNotes] = useState(item.notes ?? "");
  const [active, setActive] = useState(item.active);
  // Target price suggestions from history (whole euros, rounded up so that the price seen hits the target):
  // a price reached now and then, and the lowest seen.
  const realistic = suggestTarget(lows, item.usual_cents);
  const typed = parseEurInput(target);
  const targetNote = typed != null ? targetWarning(typed, lows, item.usual_cents) : null;
  const suggestions = [
    realistic ? { label: "Realistinen", cents: realistic.cents } : null,
    item.min_all_cents != null ? { label: "Alin hinta", cents: Math.ceil(item.min_all_cents / 100) * 100 } : null,
  ].filter((x): x is { label: string; cents: number } => x != null && x.cents > 0)
    .filter((x, i, a) => a.findIndex((y) => y.cents === x.cents) === i);
  const [busy, setBusy] = useState(false);

  const save = async (e: Event) => {
    e.preventDefault();
    if (target.trim() && parseEurInput(target) == null) return toast("Tavoitehinta ei ole kelvollinen luku");
    setBusy(true);
    const { error } = await supabase.from("wish_items").update({
      name: name.trim(),
      tags,
      target_price_cents: parseEurInput(target),
      priority,
      notes: notes.trim() || null,
      active,
    }).eq("id", item.id);
    setBusy(false);
    if (error) toast(error.message);
    else {
      toast("Tallennettu");
      onSaved();
    }
  };

  const remove = async () => {
    if (await moveToTrash(item.id, item.name)) go("#/");
  };

  return (
    <details class="panel">
      <summary>Muokkaa tietoja</summary>
      <form class="stack" onSubmit={save}>
        <label class="field"><span>Nimi</span>
          <input required value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </label>
        <div class="row">
          <label class="field"><span>Tavoitehinta (€)</span>
            <input inputMode="decimal" value={target} placeholder="Ei tavoitetta" onInput={(e) => setTarget((e.target as HTMLInputElement).value)} />
          </label>
          <label class="field"><span>Prioriteetti</span>
            <select value={priority} onChange={(e) => setPriority(Number((e.target as HTMLSelectElement).value) as 1 | 2 | 3)}>
              {[1, 2, 3].map((p) => <option value={p}>{PRIORITY[p]}</option>)}
            </select>
          </label>
        </div>
        {suggestions.length > 0 && (
          <div class="tag-list" aria-label="Tavoitehinnan ehdotukset">
            {suggestions.map((sg) => (
              <button type="button" class="tag-pick" key={sg.label} onClick={() => setTarget(centsToInput(sg.cents))}>
                {sg.label}: {eur(sg.cents)}
              </button>
            ))}
          </div>
        )}
        {targetNote && <p class="claim-warn"><IconAlert width={16} height={16} /><span class="num">{targetNote}</span></p>}
        <div class="field">
          <label for="edit-tags"><span>Tagit</span></label>
          <TagInput id="edit-tags" value={tags} onChange={setTags} />
        </div>
        <label class="field"><span>Muistiinpanot</span>
          <textarea value={notes} onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)} />
        </label>
        <label class="check">
          <input type="checkbox" checked={active} onChange={(e) => setActive((e.target as HTMLInputElement).checked)} />
          Seuranta käytössä
        </label>
        <div class="actions">
          <button class="btn primary" disabled={busy}>Tallenna</button>
          <button type="button" class="btn danger" onClick={remove}>Poista toiveasia</button>
        </div>
      </form>
    </details>
  );
}

function RulesPanel({ item, onSaved }: { item: WishSummary; onSaved: () => void }) {
  const [household, setHousehold] = useState<unknown>({});
  const base = mergeRules(household);
  const custom = Object.keys((item.rules ?? {}) as object).length > 0;
  const [editing, setEditing] = useState(custom);
  const [r, setR] = useState<Rules>(mergeRules(household, item.rules));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    supabase.from("households").select("default_rules").maybeSingle().then(({ data }) => {
      setHousehold(data?.default_rules ?? {});
      setR(mergeRules(data?.default_rules ?? {}, item.rules));
    });
  }, [item.id]);

  const store = async (rules: unknown, msg: string) => {
    setBusy(true);
    const { error } = await supabase.from("wish_items").update({ rules }).eq("id", item.id);
    setBusy(false);
    if (error) toast(error.message);
    else {
      toast(msg);
      onSaved();
    }
  };

  const effective = custom ? mergeRules(household, item.rules) : base;
  return (
    <details class="panel">
      <summary>
        Hälytyssäännöt
        <span class="summary-meta">{custom ? "mukautettu" : "yleiset"}</span>
      </summary>
      <div class="stack">
        <p class="muted">
          {custom ? "Tällä tuotteella on omat säännöt: " : "Käytössä yleiset säännöt (Asetukset → Hälytykset): "}
          {rulesSummary(effective)}.
        </p>
        {!editing ? (
          <div class="actions">
            <button class="btn" onClick={() => { setR(effective); setEditing(true); }}>Mukauta tälle tuotteelle</button>
            <a class="btn ghost" href="#/settings">Yleiset säännöt</a>
          </div>
        ) : (
          <form class="stack" onSubmit={(e) => { e.preventDefault(); store(diffRules(r, base), "Säännöt tallennettu tälle tuotteelle"); }}>
            <RulesForm value={r} onChange={setR} targetSet={item.target_price_cents != null} />
            <div class="actions">
              <button class="btn primary" disabled={busy}>Tallenna</button>
              <button type="button" class="btn ghost" disabled={busy}
                onClick={() => { setEditing(false); store({}, "Palautettu yleisiin sääntöihin"); }}>
                {custom ? "Palauta yleiset" : "Peru"}
              </button>
            </div>
          </form>
        )}
      </div>
    </details>
  );
}

/** A hinta.fi product page that is gone (the product moved to a new page). */
const isMovedHintaFi = (l: ProductLink) =>
  l.active && l.shops?.domain === "hinta.fi" && l.last_status === "error" && /HTTP 404/.test(l.last_error ?? "");

/** Looks the product up again on hinta.fi by EAN and offers to point the broken link to the new page. */
function HintaFiRepair({ itemId, link, onDone }: { itemId: string; link: ProductLink; onDone: () => void }) {
  const [found, setFound] = useState<{ url: string; name: string | null; shops: number } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    invoke<{ byEan: boolean; product: { url: string; name: string | null; offers: unknown[] } | null; existingLink: unknown }>(
      "find-offers",
      { wish_item_id: itemId },
    ).then((f) => {
      if (f.byEan && f.product && f.product.url !== link.url && !f.existingLink) {
        setFound({ url: f.product.url, name: f.product.name, shops: f.product.offers.length });
      }
    }).catch(() => { /* the link row shows the error anyway */ });
  }, [link.id]);
  if (!found) return null;
  const swap = async () => {
    setBusy(true);
    const { error } = await supabase.from("product_links")
      .update({ url: found.url, last_status: null, last_error: null, fail_count: 0, failing_since: null })
      .eq("id", link.id);
    if (error) {
      setBusy(false);
      return toast(error.message);
    }
    await invoke("fetch-prices", { link_ids: [link.id] }).catch(() => {});
    toast("hinta.fi-linkki päivitetty, hintahistoria säilyy");
    onDone();
  };
  return (
    <div class="notice warn stack-sm">
      <span>
        hinta.fi on siirtänyt tuotteen uudelle sivulle (vanha antaa 404). EAN-koodilla löytyi:{" "}
        <strong>{found.name ?? found.url}</strong>{found.shops ? `, ${found.shops} kauppaa` : ""}.
      </span>
      <div class="actions">
        <button class="btn small primary" disabled={busy} onClick={swap}>Vaihda linkki</button>
        <a class="btn small ghost" href={found.url} target="_blank" rel="noopener noreferrer"><IconExternal /> Avaa</a>
      </div>
    </div>
  );
}

type PriceLevel = { usual_cents: number | null; low_cents: number | null; low_ts: string | null; low_shop: string | null };

/** The item's usual price and its lowest price of the 90 days before a moment. */
async function priceLevelBefore(itemId: string, before: string): Promise<PriceLevel | null> {
  const { data } = await supabase.rpc("item_price_stats", { p_item: itemId, p_before: before }).maybeSingle();
  return data as PriceLevel | null;
}

/** Pieces from a form field: a whole number 1–999, else null. */
function parseQty(v: string): number | null {
  const n = Number(v.trim());
  return Number.isInteger(n) && n >= 1 && n <= 999 ? n : null;
}

function PurchasePanel({ item, onSaved }: { item: WishSummary; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState(centsToInput(item.best_price_cents));
  const [seller, setSeller] = useState(item.best_seller ?? "");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [qty, setQty] = useState("1");
  const [busy, setBusy] = useState(false);
  const [level, setLevel] = useState<PriceLevel | null>(null);
  const [editRef, setEditRef] = useState<string | null>(null);
  const [editQty, setEditQty] = useState("1");
  const [purchases, setPurchases] = useState<PurchaseRow[]>([]);
  const [reviews, setReviews] = useState<Map<number, PurchaseReview>>(new Map());

  useEffect(() => {
    if (item.purchased_at) priceLevelBefore(item.id, item.purchased_at).then(setLevel);
    supabase.from("purchases").select("*").eq("wish_item_id", item.id).order("purchased_at", { ascending: false })
      .then(({ data }) => setPurchases((data ?? []) as PurchaseRow[]));
    loadReviews(item.id).then(setReviews);
  }, [item]);
  const isOpen = (r: PurchaseRow) => item.purchased_at != null && Date.parse(r.purchased_at) === Date.parse(item.purchased_at);
  const current = purchases.find(isOpen);
  const earlier = purchases.filter((r) => !isOpen(r));

  // Purchases made before the item went back on the wish list (bought again later).
  const earlierList = earlier.length > 0 && (
    <div class="stack-sm">
      <p class="meta">Ostettu aiemmin:</p>
      {earlier.map((r) => {
        const s = savingsOf(asBought(r));
        return (
          <p class="meta num" key={r.id}>
            {new Date(r.purchased_at).toLocaleDateString("fi-FI")}: {qtyPrefix(asBought(r))}{eur(r.price_cents)}
            {r.seller ? `, ${r.seller}` : ""}{s != null && s > 0 ? ` · säästö ${eur(s)}` : ""}
          </p>
        );
      })}
    </div>
  );

  if (item.purchased_at) {
    const n = qtyOf(item);
    const saved = savingsOf(item);
    const lowBefore = level?.low_cents != null ? { cents: level.low_cents, ts: level.low_ts!, where: level.low_shop } : null;
    const verdict = current ? reviewPurchase(current.price_cents, current.purchased_at, reviews.get(current.id)) : null;
    const wasCheaper = lowBefore != null && item.purchased_price_cents != null &&
      item.purchased_price_cents - lowBefore.cents >= 100 && lowBefore.cents < item.purchased_price_cents * 0.99;
    const saveRef = async () => {
      const cents = editRef?.trim() ? parseEurInput(editRef) : null;
      if (editRef?.trim() && cents == null) return toast("Hinta ei ole kelvollinen luku");
      const pieces = parseQty(editQty);
      if (pieces == null) return toast("Määrä on 1–999 kpl");
      const { error } = await supabase.rpc("update_purchase", { p_item: item.id, p_qty: pieces, p_ref: cents });
      if (error) return toast(error.message);
      setEditRef(null);
      toast("Ostos tallennettu");
      onSaved();
    };
    const watchDays = Math.max(0, AFTER_PURCHASE_DAYS - Math.floor((Date.now() - Date.parse(item.purchased_at)) / 86_400_000));
    const reopen = async (keep: boolean) => {
      const ask = keep
        ? "Palautetaanko tuote toivelistalle ostettavaksi uudelleen? Tämä ostos ja sen säästö säilyvät ostoksissa, ja hälytykset alkavat taas."
        : "Perutaanko ostomerkintä (esim. tuote palautettiin)? Ostos poistuu ostoksista ja säästöistä. Seuranta ja hälytykset jatkuvat, historia säilyy.";
      if (!confirm(ask)) return;
      const { error } = await supabase.rpc("reopen_item", { p_item: item.id, p_keep: keep });
      if (error) toast(error.message);
      else { toast(keep ? "Taas toivelistalla" : "Ostos peruttu, seuranta jatkuu"); onSaved(); }
    };
    return (
      <div class="card purchased stack-sm">
        <strong class="num">
          Ostettu {new Date(item.purchased_at).toLocaleDateString("fi-FI")}: {qtyPrefix(item)}{eur(item.purchased_price_cents!)}
          {n > 1 ? ` (yhteensä ${eur(spentOf(item))})` : ""}{item.purchased_seller ? `, ${item.purchased_seller}` : ""}
        </strong>
        {saved != null && saved > 0 && (
          <p class="reco reco-buy num">
            Säästit {eur(saved)} tavalliseen hintaan ({eur(item.purchased_ref_cents!)}{n > 1 ? "/kpl" : ""}) verrattuna
            {n > 1 ? `: ${eur(saved / n)} × ${n} kpl` : ""}.
          </p>
        )}
        {saved != null && saved <= 0 && (
          <p class="meta num">Tavallinen hinta ostohetkellä {eur(item.purchased_ref_cents!)}{n > 1 ? "/kpl" : ""}: ei säästöä.</p>
        )}
        {current?.ref_first_cents != null && (
          <p class="meta num">
            Tavallinen hinta tarkistettiin oston jälkeen (ensin {eur(current.ref_first_cents)}), koska alennus oli kestänyt pitkään tai hintoja oli vain vähän.
          </p>
        )}
        {/* "Earlier" is told by the line below, with the day and the shop. */}
        {verdict && verdict.kind !== "earlier" && <p class={verdict.kind === "best" ? "reco reco-buy num" : "meta num"}>{verdict.text}.</p>}
        {wasCheaper ? (
          <p class="claim-warn">
            <IconAlert width={16} height={16} />
            <span class="num">
              Tuote oli aiemmin halvempi: {eur(lowBefore!.cents)} ({[lowBefore!.where, fiDay(lowBefore!.ts)].filter(Boolean).join(", ")}).
            </span>
          </p>
        ) : lowBefore && (
          <p class="meta num">Alin hinta 3 kk ennen ostoa: {eur(lowBefore.cents)} ({[lowBefore.where, fiDay(lowBefore.ts)].filter(Boolean).join(", ")}).</p>
        )}
        {editRef == null ? (
          <button class="btn ghost small" style="align-self:flex-start" onClick={() => { setEditQty(String(n)); setEditRef(centsToInput(item.purchased_ref_cents)); }}>
            Muokkaa määrää tai tavallista hintaa
          </button>
        ) : (
          <div class="stack-sm">
            <label class="field"><span>Kappaletta</span>
              <input inputMode="numeric" value={editQty} onInput={(e) => setEditQty((e.target as HTMLInputElement).value)} />
            </label>
            <label class="field"><span>Tavallinen hinta ostohetkellä (€/kpl)</span>
              <input inputMode="decimal" value={editRef} onInput={(e) => setEditRef((e.target as HTMLInputElement).value)} />
            </label>
            <p class="meta">Laske historiasta = tavallinen hinta ennen ostoa, mukana hintaoppaan hintahistoria.</p>
            <div class="actions">
              <button class="btn small" onClick={() => {
                const c = level?.usual_cents;
                if (c == null) toast("Ostoa edeltävältä ajalta ei ole hintoja");
                else setEditRef(centsToInput(c));
              }}>Laske historiasta</button>
              <button class="btn primary small" onClick={saveRef}>Tallenna</button>
              <button class="btn ghost small" onClick={() => setEditRef(null)}>Peru</button>
            </div>
          </div>
        )}
        {watchDays > 0 ? (
          <p class="meta">Hintaa seurataan vielä {watchDays} pv. Jos se laskee alle ostohinnan, saat ilmoituksen (palautusoikeus tai hintatakuu).</p>
        ) : (
          <p class="meta">
            Hinta haetaan kerran päivässä, jotta näet sen, jos haluat ostaa uudelleen. Hälytyksiä ei tule.
            {item.best_price_cents != null && item.purchased_price_cents != null && item.best_price_cents >= item.purchased_price_cents
              ? ` Paras hinta nyt ${eur(item.best_price_cents)} (${item.best_seller}).`
              : ""}
          </p>
        )}
        {item.best_price_cents != null && item.purchased_price_cents != null && item.best_price_cents < item.purchased_price_cents && (
          <p class="reco reco-buy"><strong>Hinta on nyt {eur(item.best_price_cents)}</strong> ({item.best_seller}), {eur(item.purchased_price_cents - item.best_price_cents)} vähemmän kuin maksoit{n > 1 ? `, ${n} kpl: ${eur((item.purchased_price_cents - item.best_price_cents) * n)}` : ""}.</p>
        )}
        {earlierList}
        <div class="actions">
          <button class="btn" onClick={() => reopen(true)}>Seuraa uudelleen</button>
          <button class="btn ghost" onClick={() => reopen(false)}>Palautettu / peru ostos</button>
          <button class="btn ghost danger" onClick={async () => { if (await moveToTrash(item.id, item.name)) go("#/"); }}>Poista ostoksista</button>
        </div>
      </div>
    );
  }

  if (!open) {
    return (
      <div class="stack-sm">
        {earlierList}
        <button class="btn" style="align-self:flex-start" onClick={() => setOpen(true)}>Merkitse ostetuksi</button>
      </div>
    );
  }

  const save = async (e: Event) => {
    e.preventDefault();
    const cents = parseEurInput(price);
    if (cents == null) return toast("Hinta ei ole kelvollinen luku");
    const pieces = parseQty(qty);
    if (pieces == null) return toast("Määrä on 1–999 kpl");
    setBusy(true);
    // The usual price before the purchase day (not just today's), incl. price history from before tracking.
    const at = new Date(`${date}T12:00:00`);
    const ref = (await priceLevelBefore(item.id, at.toISOString()))?.usual_cents ?? item.usual_cents;
    const { error } = await supabase.rpc("mark_purchased", {
      p_item: item.id,
      p_at: at.toISOString(),
      p_price: cents,
      p_qty: pieces,
      p_seller: seller.trim() || null,
      p_ref: ref,
    });
    setBusy(false);
    if (error) toast(error.message);
    else {
      toast(ref && ref > cents ? `Ostettu! Säästit ${eur((ref - cents) * pieces)}.` : "Merkitty ostetuksi");
      onSaved();
    }
  };

  return (
    <form class="card stack" onSubmit={save}>
      <h3>Merkitse ostetuksi</h3>
      <div class="row">
        <label class="field"><span>Hinta (€/kpl)</span>
          <input inputMode="decimal" required value={price} onInput={(e) => setPrice((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field"><span>Kappaletta</span>
          <input inputMode="numeric" required value={qty} onInput={(e) => setQty((e.target as HTMLInputElement).value)} />
        </label>
      </div>
      <label class="field"><span>Päivä</span>
        <input type="date" required value={date} onInput={(e) => setDate((e.target as HTMLInputElement).value)} />
      </label>
      <label class="field"><span>Kauppa</span>
        <input value={seller} onInput={(e) => setSeller((e.target as HTMLInputElement).value)} />
      </label>
      <p class="meta">Normaalit hälytykset loppuvat. Hintaa seurataan vielä {AFTER_PURCHASE_DAYS} pv, ja jos se laskee alle ostohinnan, saat ilmoituksen. Sen jälkeen hinta haetaan kerran päivässä, ja tuotteen voi palauttaa toivelistalle (Seuraa uudelleen). Säästö lasketaan tuotteen tavalliseen hintaan{item.usual_cents ? `: ${eur(item.usual_cents)}` : ""} kertaa kappalemäärä.</p>
      <div class="actions">
        <button class="btn primary" disabled={busy}>Tallenna</button>
        <button type="button" class="btn ghost" onClick={() => setOpen(false)}>Peru</button>
      </div>
    </form>
  );
}
