import { useEffect, useMemo, useState } from "preact/hooks";
import { allRows, supabase } from "../lib/supabase.ts";
import type { Shop, WishSummary } from "../lib/types.ts";
import { AVAILABILITY, ago, eur, pctDelta, signedPct } from "../lib/format.ts";
import { asShopItem, compareOther, indexShops, type ShopOffer, type ShopSeriesRow } from "../lib/shop-view.ts";
import { qtyPrefix, savingsOf, totalSaved } from "../lib/purchases.ts";
import { loadPurchases } from "../lib/purchase-log.ts";
import { assessDeal, type DealAssessment, TIERS } from "../lib/deals.ts";
import { countTags, hasTag } from "../lib/tags.ts";
import { useCached } from "../lib/cache.ts";
import { dataVersion, session } from "../lib/store.ts";
import { TopBar } from "../components/chrome.tsx";
import { CampaignBadge } from "../components/CampaignBadge.tsx";
import { Sparkline } from "../components/Sparkline.tsx";
import { IconAlert, IconArrowDown, IconArrowUp, IconCheck, IconExternal, IconPlus } from "../components/icons.tsx";

type Mode = "list" | "groups";
type Density = "cards" | "compact";
type TrendRow = { wish_item_id: string; mins: number[] };
const UNTAGGED = "\u0000untagged";
const NO_HINTAOPAS = "\u0000no-hintaopas"; // items without a hintaopas.fi link (no price history)

/** Shop chosen in the "Kauppa" menu: the list shows that shop's price for each item it sells. */
type ShopCtx = { name: string; offers: Map<string, ShopOffer>; deals: Map<string, DealAssessment> };
const SERIES_COLS =
  "wish_item_id, seller, seller_name, domain, shop_strategy, url, price_cents, ts, availability, shipping_cents, lowest_30d_cents, own_low_30d_cents, obs_count";

// View preferences: stored on this device, per signed-in user (never shared with the household).
function usePref<T extends string>(name: string, initial: T): [T, (v: T) => void] {
  const key = `${session.value?.user.id ?? "anon"}:${name}`;
  const [v, setV] = useState<T>(() => {
    try {
      // Fallback: unprefixed key from versions before per-user prefs.
      return (localStorage.getItem(key) ?? localStorage.getItem(name) ?? initial) as T;
    } catch {
      return initial;
    }
  });
  return [v, (next: T) => {
    setV(next);
    try {
      localStorage.setItem(key, next);
    } catch { /* private mode */ }
  }];
}

export function ListView() {
  // Cached: the previous list shows at once while the new one loads.
  const [items, setItems] = useCached<WishSummary[] | null>("list-items", null);
  const [refreshing, setRefreshing] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [showPurchased, setShowPurchased] = useState(false);
  const [savedTotal, setSavedTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = usePref<Mode>("list-mode", "list");
  const [tag, setTag] = usePref<string>("list-tag", "");
  const [density, setDensity] = usePref<Density>("list-density", "cards");
  const [query, setQuery] = useState("");
  const [trendRows, setTrendRows] = useCached<TrendRow[]>("list-trend", []);
  const [hintaopasIds, setHintaopasIds] = useCached<string[] | null>("list-hintaopas", null);
  const [shopKey, setShopKey] = usePref<string>("list-shop", "");
  const [seriesRows, setSeriesRows] = useCached<ShopSeriesRow[]>("list-series", []);
  const [shops, setShops] = useCached<Pick<Shop, "domain" | "name" | "strategy">[]>("list-shops", []);

  useEffect(() => {
    let current = true;
    load(() => current).catch((e) => current && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => current && setRefreshing(false));
    return () => { current = false; };
  }, [dataVersion.value]);

  async function load(isCurrent: () => boolean) {
    setRefreshing(true);
    setError(null);
    // Without a valid token the API would answer with empty lists, which must not replace the saved ones.
    const { data: auth } = await supabase.auth.getSession();
    if (!isCurrent()) return;
    if (!auth.session) throw new Error("Ei yhteyttä. Hinnat ovat viime käynniltä.");

    // Any hintaopas link counts: one whose shops are all followed directly is switched off after its first
    // fetch, which already stored the price history.
    supabase.from("product_links").select("wish_item_id, shops!inner(domain)").eq("shops.domain", "hintaopas.fi")
      .then(({ data }) => isCurrent() && data && setHintaopasIds([...new Set(data.map((l) => l.wish_item_id as string))]));
    // All purchases count, also those of items put back on the wish list to buy again.
    loadPurchases().then((rows) => isCurrent() && setSavedTotal(totalSaved(rows)));
    supabase.from("v_item_trend").select("wish_item_id, mins")
      .then(({ data }) => isCurrent() && data && setTrendRows(data as TrendRow[]));
    Promise.all([
      allRows<ShopSeriesRow>((a, b) => supabase.from("v_series").select(SERIES_COLS).eq("tracked", true).range(a, b)),
      supabase.from("shops").select("domain, name, strategy"),
    ]).then(([rows, sh]) => {
      if (!isCurrent()) return;
      if (rows.length) setSeriesRows(rows); // empty also when the request failed
      if (sh.data) setShops(sh.data as Pick<Shop, "domain" | "name" | "strategy">[]);
    });
    const { data, error } = await supabase.from("v_wish_summary").select("*").order("priority").order("name");
    if (!isCurrent()) return;
    if (error) throw new Error(error.message);
    setItems(data as WishSummary[]);
  }

  const trend = useMemo(() => new Map(trendRows.map((r) => [r.wish_item_id, r.mins])), [trendRows]);
  const withHintaopas = useMemo(() => hintaopasIds && new Set(hintaopasIds), [hintaopasIds]);
  const shopIndex = useMemo(() => indexShops(seriesRows, shops), [seriesRows, shops]);
  const activeShop = shopIndex.options.find((o) => o.key === shopKey) ?? null; // a vanished shop falls back to "all"
  const shop: ShopCtx | null = useMemo(() => {
    if (!activeShop) return null;
    const offers = shopIndex.offers(activeShop.key);
    const deals = new Map<string, DealAssessment>();
    for (const i of items ?? []) {
      const o = offers.get(i.id);
      if (o) deals.set(i.id, assessDeal(asShopItem(i, o, activeShop.name), shopIndex.obsByItem.get(i.id) ?? 0));
    }
    return { name: activeShop.name, offers, deals };
  }, [shopIndex, activeShop?.key, items]);

  const base = (items ?? []).filter((i) => !i.purchased_at && (showInactive || i.active));
  const tagCounts = useMemo(() => countTags(base), [items, showInactive]);
  const untaggedCount = base.filter((i) => i.tags.length === 0).length;
  const noHintaopas = (i: WishSummary) => withHintaopas != null && !withHintaopas.has(i.id) && !(i.history_days ?? 0);
  const noHintaopasCount = base.filter(noHintaopas).length;
  // A remembered tag that no longer exists falls back to "all".
  const activeTag = tag === UNTAGGED
    ? (untaggedCount ? tag : "")
    : tag === NO_HINTAOPAS
    ? (noHintaopasCount ? tag : "")
    : tagCounts.some((t) => t.tag === tag)
    ? tag
    : "";

  const q = query.trim().toLocaleLowerCase("fi");
  const visible = base
    .filter((i) =>
      !activeTag ||
      (activeTag === UNTAGGED ? i.tags.length === 0 : activeTag === NO_HINTAOPAS ? noHintaopas(i) : hasTag(i.tags, activeTag))
    )
    .filter((i) => !q || i.name.toLocaleLowerCase("fi").includes(q) || i.tags.some((t) => t.toLocaleLowerCase("fi").includes(q)));
  const inShop = shop ? visible.filter((i) => shop.offers.has(i.id)) : visible;
  const notInShop = visible.length - inShop.length;
  // In a shop the best deals come first: "what was on offer here?"
  const shown = inShop.sort((a, b) =>
    (shop ? (shop.deals.get(b.id)?.score ?? 0) - (shop.deals.get(a.id)?.score ?? 0) : 0) ||
    Number(b.unread_alerts > 0) - Number(a.unread_alerts > 0) || a.priority - b.priority
  );
  const shopDeals = shop ? shown.filter((i) => (shop.deals.get(i.id)?.score ?? 0) >= 5).length : 0;

  const inactiveCount = (items ?? []).filter((i) => !i.active && !i.purchased_at).length;
  const purchased = (items ?? []).filter((i) => i.purchased_at)
    .sort((a, b) => (b.purchased_at ?? "").localeCompare(a.purchased_at ?? ""));
  const lastFetch = (items ?? []).map((i) => i.last_fetched_at).filter(Boolean).sort().at(-1) ?? null;
  const hasTags = tagCounts.length > 0;
  const showSearch = (items?.length ?? 0) > 6;

  return (
    <div class="page stack">
      <TopBar title="Toivelista" />
      <CampaignBadge />
      {error && <div class="notice bad">{error}</div>}
      {items === null && !error && (
        <div class="list" aria-busy="true">
          <div class="skeleton" />
          <div class="skeleton" />
        </div>
      )}
      {items?.length === 0 && (
        <div class="empty">
          <h2>Ei vielä seurattavia tuotteita</h2>
          <p>Liitä tuotesivun linkki mistä tahansa verkkokaupasta tai hintavertailusta. Hinta haetaan heti ja sen jälkeen ajastetusti.</p>
          <a class="btn primary" href="#/add">
            <IconPlus /> Lisää tuote
          </a>
        </div>
      )}

      {items && items.length > 0 && (
        <div class="stack-sm">
          {showSearch && (
            <input
              type="search"
              placeholder="Hae nimellä tai tagilla"
              aria-label="Hae toiveista"
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            />
          )}
          {shopIndex.options.length > 1 && (
            <label class="field shop-pick">
              <span>Kauppa</span>
              <select value={activeShop?.key ?? ""} onChange={(e) => setShopKey((e.target as HTMLSelectElement).value)}>
                <option value="">Kaikki kaupat (halvin hinta)</option>
                {shopIndex.options.map((o) => <option key={o.key} value={o.key}>{o.name} ({o.count})</option>)}
              </select>
            </label>
          )}
          {(hasTags || noHintaopasCount > 0) && (
            <div class="list-controls">
              <div class="chips-scroll" role="group" aria-label="Suodata tagilla">
                <button class="filter-chip" aria-pressed={!activeTag} onClick={() => setTag("")}>
                  Kaikki <span class="n">{base.length}</span>
                </button>
                {tagCounts.map((t) => (
                  <button key={t.tag} class="filter-chip" aria-pressed={activeTag === t.tag} onClick={() => setTag(activeTag === t.tag ? "" : t.tag)}>
                    {t.tag} <span class="n">{t.count}</span>
                  </button>
                ))}
                {untaggedCount > 0 && (
                  <button class="filter-chip" aria-pressed={activeTag === UNTAGGED} onClick={() => setTag(activeTag === UNTAGGED ? "" : UNTAGGED)}>
                    Ilman tagia <span class="n">{untaggedCount}</span>
                  </button>
                )}
                {noHintaopasCount > 0 && (
                  <button class="filter-chip" aria-pressed={activeTag === NO_HINTAOPAS} onClick={() => setTag(activeTag === NO_HINTAOPAS ? "" : NO_HINTAOPAS)}>
                    Ilman hintaopasta <span class="n">{noHintaopasCount}</span>
                  </button>
                )}
              </div>
            </div>
          )}
          <div class="view-controls">
            {hasTags ? (
              <div class="seg" role="group" aria-label="Ryhmittely">
                <button aria-pressed={mode === "list"} onClick={() => setMode("list")}>Lista</button>
                <button aria-pressed={mode === "groups"} onClick={() => setMode("groups")}>Ryhmät</button>
              </div>
            ) : <span />}
            <div class="seg" role="group" aria-label="Tiiviys">
              <button aria-pressed={density === "cards"} onClick={() => setDensity("cards")}>Kortit</button>
              <button aria-pressed={density === "compact"} onClick={() => setDensity("compact")}>Tiivis</button>
            </div>
          </div>
          <p class="meta">
            {shop && <>{shopDeals > 0 ? `${shopDeals} ${shopDeals === 1 ? "tarjous" : "tarjousta"} kaupassa ${shop.name} · ` : `Ei tarjouksia kaupassa ${shop.name} · `}</>}
            Viimeisin haku {ago(lastFetch)}{refreshing && " · päivitetään…"}
          </p>
        </div>
      )}

      {items && items.length > 0 && shown.length === 0 && (
        <p class="muted">
          {shop && visible.length > 0 ? `Kaupasta ${shop.name} ei ole hintaa näille toiveille.` : `Ei osumia${q ? ` haulla "${query.trim()}"` : ""}.`}
        </p>
      )}

      {shown.length > 0 && (mode === "groups" && hasTags
        ? <Groups items={shown} order={tagCounts.map((t) => t.tag)} density={density} trend={trend} shop={shop} />
        : <Items items={shown} density={density} trend={trend} shop={shop} />)}

      {shop && notInShop > 0 && shown.length > 0 && (
        <p class="meta">{notInShop} {notInShop === 1 ? "toive ei ole" : "toivetta ei ole"} seurannassa kaupassa {shop.name}.</p>
      )}

      {inactiveCount > 0 && (
        <button class="btn ghost" onClick={() => setShowInactive(!showInactive)}>
          {showInactive ? "Piilota pois käytöstä olevat" : `Näytä pois käytöstä olevat (${inactiveCount})`}
        </button>
      )}

      {purchased.length > 0 && (
        <section class="stack-sm" aria-label="Ostetut">
          <button class="btn ghost" onClick={() => setShowPurchased(!showPurchased)}>
            {showPurchased ? "Piilota ostetut" : `Ostetut (${purchased.length})`}
            {savedTotal > 0 && <span class="saved-total num"> · säästit {eur(savedTotal)}</span>}
          </button>
          {showPurchased && (
            <div class="rows">
              {purchased.map((i) => {
                const saved = savingsOf(i);
                return (
                  <a class="row-item" href={`#/item/${i.id}`} key={i.id}>
                    <span class="row-dot" aria-hidden="true" />
                    <span class="row-main">
                      <span class="row-name">{i.name}</span>
                      <span class="row-sub">
                        <span class="row-price num">{qtyPrefix(i)}{eur(i.purchased_price_cents!)}</span>
                        {saved != null && saved > 0 && <span class="row-delta down num">säästö {eur(saved)}</span>}
                        <span class="row-seller">{i.purchased_seller ?? ""} · {new Date(i.purchased_at!).toLocaleDateString("fi-FI")}</span>
                      </span>
                    </span>
                  </a>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

type ItemsProps = { items: WishSummary[]; density: Density; trend: Map<string, number[]>; shop: ShopCtx | null };

function Items({ items, density, trend, shop }: ItemsProps) {
  if (shop) {
    return density === "compact"
      ? <div class="rows">{items.map((i) => <ShopRow key={i.id} item={i} offer={shop.offers.get(i.id)!} deal={shop.deals.get(i.id)!} />)}</div>
      : (
        <div class="list">
          {items.map((i) => (
            <ShopCard key={i.id} item={i} shop={shop.name} offer={shop.offers.get(i.id)!} deal={shop.deals.get(i.id)!} trend={trend.get(i.id) ?? []} />
          ))}
        </div>
      );
  }
  return density === "compact"
    ? <div class="rows">{items.map((i) => <CompactRow key={i.id} item={i} />)}</div>
    : <div class="list">{items.map((i) => <ItemCard key={i.id} item={i} trend={trend.get(i.id) ?? []} />)}</div>;
}

/** The shop's price against the cheapest other shop, in words. */
function Comparison({ offer: o }: { offer: ShopOffer }) {
  const c = compareOther(o);
  if (c.kind === "only") return <span class="meta">Ei muita kauppoja seurannassa</span>;
  if (c.kind === "cheapest") return <span class="chip good"><IconCheck /> Halvin, {eur(-c.diff)} alle {o.other!.name}</span>;
  if (c.kind === "same") return <span class="chip good"><IconCheck /> Sama kuin halvin ({o.other!.name})</span>;
  return <span class="chip warn">{o.other!.name} {eur(c.diff)} halvempi: {eur(o.other!.cents)}</span>;
}

/** One item at the chosen shop: the shop's price, whether it is a deal, and the cheapest other shop. */
function ShopCard({ item: i, shop, offer: o, deal: a, trend }: { item: WishSummary; shop: string; offer: ShopOffer; deal: DealAssessment; trend: number[] }) {
  const delta = i.usual_cents ? pctDelta(o.price_cents, i.usual_cents) : null;
  const tierLabel = TIERS.find((t) => t.tier === a.tier)?.label;
  const out = o.availability === "out_of_stock";
  return (
    <div class={`card deal-card${i.active ? "" : " inactive"}`}>
      <a class="deal-main" href={`#/item/${i.id}`}>
        <div class="head">
          <span class="name">{i.name}</span>
          {i.unread_alerts > 0 && <span class="chip good">{i.unread_alerts} uutta</span>}
        </div>
        <div class="price-row">
          <span class={`price num${o.stale || out ? " is-out" : ""}`}>{eur(o.price_cents)}</span>
          {delta != null && delta !== 0 && !o.stale && (
            <span class={`delta num ${delta < 0 ? "down" : "up"}`}>
              {delta < 0 ? <IconArrowDown width={14} height={14} style="vertical-align:-2px" /> : <IconArrowUp width={14} height={14} style="vertical-align:-2px" />}
              {" "}{signedPct(delta)} vs tavallinen
            </span>
          )}
          <Sparkline values={trend} />
          {out && <span class="chip neutral">{AVAILABILITY.out_of_stock}</span>}
        </div>
        {o.stale
          ? <p class="claim-warn"><IconAlert width={16} height={16} /><span>Hinta {ago(o.ts)}: kaupan sivua ei ole luettu hetkeen.</span></p>
          : (
            <div class="actions">
              {a.recommendation === "buy" && <span class="chip good"><IconCheck /> Ostosuositus</span>}
              {a.recommendation !== "buy" && tierLabel && <span class="chip good">{tierLabel}</span>}
              {a.recommendation === "consider" && !tierLabel && <span class="chip neutral">Harkitse</span>}
              {!out && <Comparison offer={o} />}
            </div>
          )}
        {a.reasons.length > 0 && <p class="meta">{a.reasons.join(", ")}</p>}
        {a.warnings.map((w) => <p class="claim-warn" key={w}><IconAlert width={16} height={16} /><span>{w}</span></p>)}
        <p class="meta">
          {i.target_price_cents != null && !a.targetHit && <>Tavoite {eur(i.target_price_cents)} · </>}
          {o.shipping_cents != null && (o.shipping_cents === 0 ? "Ilmainen toimitus · " : `Toimitettuna ${eur(o.price_cents + o.shipping_cents)} · `)}
          päivitetty {ago(o.ts)}
        </p>
      </a>
      <a class={`btn deal-shop${a.recommendation === "buy" ? " primary" : ""}`} href={o.url} target="_blank" rel="noopener noreferrer">
        <IconExternal /> Avaa {shop}
      </a>
    </div>
  );
}

/** Compact row at the chosen shop: price · change vs usual · cheapest other shop. */
function ShopRow({ item: i, offer: o, deal: a }: { item: WishSummary; offer: ShopOffer; deal: DealAssessment }) {
  const delta = i.usual_cents && !o.stale ? pctDelta(o.price_cents, i.usual_cents) : null;
  const out = o.availability === "out_of_stock";
  const c = compareOther(o);
  return (
    <a class={`row-item${i.active ? "" : " inactive"}`} href={`#/item/${i.id}`}>
      <span class={`row-dot${i.unread_alerts > 0 ? " on" : ""}`} aria-hidden="true" />
      <span class="row-main">
        <span class="row-name">
          {i.name}
          {i.unread_alerts > 0 && <span class="visually-hidden"> ({i.unread_alerts} uutta hälytystä)</span>}
        </span>
        <span class="row-sub">
          <span class={`row-price num${a.targetHit ? " is-hit" : ""}${out || o.stale ? " is-out" : ""}`}>
            {a.targetHit && <IconCheck aria-label="Tavoite alittui" />}
            {eur(o.price_cents)}
          </span>
          {delta != null && delta !== 0 && <span class={`row-delta num ${delta < 0 ? "down" : "up"}`}>{signedPct(delta)}</span>}
          <span class="row-seller">
            {o.stale ? `hinta ${ago(o.ts)}` : out ? "loppu"
              : c.kind === "cheapest" || c.kind === "same" ? "halvin"
              : c.kind === "dearer" ? `${o.other!.name} ${eur(c.diff)} halvempi`
              : ""}
          </span>
          {i.failing_links > 0 && <IconAlert class="row-warn" aria-label="Linkki ei toimi" />}
        </span>
      </span>
    </a>
  );
}

/** Compact two-level row: name on top, price · change · shop underneath. */
function CompactRow({ item: i }: { item: WishSummary }) {
  const delta = i.best_price_cents != null && i.usual_cents ? pctDelta(i.best_price_cents, i.usual_cents) : null;
  const targetHit = i.best_price_cents != null && i.target_price_cents != null && i.best_price_cents <= i.target_price_cents;
  const out = i.best_availability === "out_of_stock";
  return (
    <a class={`row-item${i.active ? "" : " inactive"}`} href={`#/item/${i.id}`}>
      <span class={`row-dot${i.unread_alerts > 0 ? " on" : ""}`} aria-hidden="true" />
      <span class="row-main">
        <span class="row-name">
          {i.name}
          {i.unread_alerts > 0 && <span class="visually-hidden"> ({i.unread_alerts} uutta hälytystä)</span>}
        </span>
        <span class="row-sub">
          <span class={`row-price num${targetHit ? " is-hit" : ""}${out || i.best_price_cents == null ? " is-out" : ""}`}>
            {targetHit && <IconCheck aria-label="Tavoite alittui" />}
            {i.best_price_cents != null ? eur(i.best_price_cents) : (i.link_count ? "Ei hintaa vielä" : "Ei linkkejä")}
          </span>
          {delta != null && delta !== 0 && (
            <span class={`row-delta num ${delta < 0 ? "down" : "up"}`}>{signedPct(delta)}</span>
          )}
          {i.best_seller && <span class="row-seller">{i.best_seller}{out ? " · loppu" : ""}</span>}
          {i.failing_links > 0 && <IconAlert class="row-warn" aria-label="Linkki ei toimi" />}
        </span>
      </span>
    </a>
  );
}

/** One collapsible section per tag (most used first); an item with several tags appears in each. */
function Groups({ items, order, density, trend, shop }: ItemsProps & { order: string[] }) {
  const groups = order
    .map((tag) => ({ tag, items: items.filter((i) => hasTag(i.tags, tag)) }))
    .filter((g) => g.items.length > 0);
  const untagged = items.filter((i) => i.tags.length === 0);
  if (untagged.length) groups.push({ tag: "Ilman tagia", items: untagged });

  return (
    <div class="stack">
      {groups.map((g) => {
        const unread = g.items.reduce((n, i) => n + i.unread_alerts, 0);
        return (
          <details class="group" open key={g.tag}>
            <summary>
              <h2>{g.tag}</h2>
              <span class="meta">{g.items.length} {g.items.length === 1 ? "tuote" : "tuotetta"}</span>
              {unread > 0 && <span class="chip good">{unread} uutta</span>}
            </summary>
            <Items items={g.items} density={density} trend={trend} shop={shop} />
          </details>
        );
      })}
    </div>
  );
}

function ItemCard({ item: i, trend }: { item: WishSummary; trend: number[] }) {
  const delta = i.best_price_cents != null && i.usual_cents ? pctDelta(i.best_price_cents, i.usual_cents) : null;
  const targetHit = i.best_price_cents != null && i.target_price_cents != null && i.best_price_cents <= i.target_price_cents;

  return (
    <a class={`card item-card${i.active ? "" : " inactive"}`} href={`#/item/${i.id}`}>
      <div class="head">
        <span class="name">{i.name}</span>
        {i.unread_alerts > 0 && <span class="chip good">{i.unread_alerts} uutta</span>}
      </div>

      {i.best_price_cents != null ? (
        <div class="price-row">
          <span class="price num">{eur(i.best_price_cents)}</span>
          <span class="muted">{i.best_seller}</span>
          <Sparkline values={trend} />
          {i.best_availability === "out_of_stock" && <span class="chip neutral">{AVAILABILITY.out_of_stock}</span>}
        </div>
      ) : (
        <p class="muted">{i.link_count === 0 ? "Ei linkkejä" : "Ei hintatietoa vielä"}</p>
      )}

      <div class="actions meta">
        {delta != null && (
          <span class={`delta num ${delta < 0 ? "down" : delta > 0 ? "up" : ""}`}>
            {delta < 0 ? <IconArrowDown width={14} height={14} style="vertical-align:-2px" /> : delta > 0 ? <IconArrowUp width={14} height={14} style="vertical-align:-2px" /> : null}
            {" "}{signedPct(delta)} vs tavallinen hinta
          </span>
        )}
        {i.target_price_cents != null && (
          targetHit
            ? <span class="chip good"><IconCheck /> Tavoite {eur(i.target_price_cents)} alittui</span>
            : <span class="num">Tavoite {eur(i.target_price_cents)}</span>
        )}
        {i.failing_links > 0 && (
          <span class="chip warn"><IconAlert /> {i.failing_links === 1 ? "1 linkki ei toimi" : `${i.failing_links} linkkiä ei toimi`}</span>
        )}
      </div>
      {i.tags.length > 0 && <p class="item-tags">{i.tags.join(" · ")}</p>}
    </a>
  );
}
