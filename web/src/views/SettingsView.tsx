import { useEffect, useState } from "preact/hooks";
import { invoke, supabase } from "../lib/supabase.ts";
import type { FetchRun, Household, Shop } from "../lib/types.ts";
import { ago, dateTime } from "../lib/format.ts";
import { dataVersion, session, toast } from "../lib/store.ts";
import { currentSubscription, disablePush, enablePush, platform } from "../lib/push.ts";
import { TopBar } from "../components/chrome.tsx";
import { IconAlert, IconShare, IconTrash } from "../components/icons.tsx";
import { versionLabel } from "../lib/version.ts";
import { type Campaign, fiDate, intervalLabel, isRunning, refreshCampaigns, runningCampaign, today } from "../lib/campaigns.ts";
import { restoreItem, TRASH_DAYS } from "../lib/trash.ts";
import { eur } from "../lib/format.ts";
import { asBought, qtyPrefix, savingsOf, spentOf } from "../lib/purchases.ts";
import { type LoggedPurchase, loadPurchases, loadReviews } from "../lib/purchase-log.ts";
import { type PurchaseReview, reviewPurchase } from "../lib/purchase-review.ts";
import { RulesForm, rulesSummary } from "../components/RulesForm.tsx";
import { DEFAULT_RULES, diffRules, mergeRules, type Rules } from "@shared/rules.ts";

const INTERVALS = [
  { min: 720, label: "2 kertaa päivässä", hint: "Oletus" },
  { min: 360, label: "4 kertaa päivässä", hint: "" },
  { min: 180, label: "8 kertaa päivässä", hint: "" },
  { min: 60, label: "Tunnin välein", hint: "" },
];

export function SettingsView() {
  return (
    <div class="page stack-lg">
      <TopBar title="Asetukset" />
      <NotificationsSection />
      <QuietHoursSection />
      <AlertRulesSection />
      <PurchasesSection />
      <HouseholdSection />
      <IntervalSection />
      <CampaignsSection />
      <LinkRepairSection />
      <ShopsSection />
      <RunsSection />
      <TrashSection />
      <section class="section">
        <h2>Tili</h2>
        <p class="muted">{session.value?.user.email}</p>
        <button class="btn" onClick={() => supabase.auth.signOut()}>Kirjaudu ulos</button>
      </section>
      <p class="meta num" style="text-align:center">Hintaseuranta {versionLabel()}</p>
    </div>
  );
}

function NotificationsSection() {
  const p = platform();
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const permission = "Notification" in window ? Notification.permission : "unsupported";

  useEffect(() => {
    currentSubscription().then((s) => setSubscribed(Boolean(s)));
  }, []);

  const enable = async () => {
    setBusy(true);
    try {
      await enablePush();
      setSubscribed(true);
      toast("Ilmoitukset sallittu tällä laitteella");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const disable = async () => {
    setBusy(true);
    await disablePush().catch((e) => toast(String(e)));
    setSubscribed(false);
    setBusy(false);
  };
  const test = async () => {
    setBusy(true);
    try {
      const r = await invoke<{ sent: number; failed: number; errors: string[] }>("push-test", {});
      toast(r.sent ? `Lähetetty ${r.sent} laitteelle` : `Ei lähetetty: ${r.errors[0] ?? "ei tilattuja laitteita"}`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="section" aria-labelledby="h-notif">
      <h2 id="h-notif">Ilmoitukset</h2>
      {p.ios && !p.standalone ? (
        <div class="notice">
          <strong>iPhonessa ilmoitukset toimivat vain kotinäytölle lisätyssä sovelluksessa.</strong>
          <ol>
            <li>Napauta Safarin jakopainiketta <IconShare width={16} height={16} style="vertical-align:-3px" />.</li>
            <li>Valitse <strong>Lisää Koti-valikkoon</strong>.</li>
            <li>Avaa Hinnat kotinäytöltä, kirjaudu ja palaa tähän näkymään.</li>
          </ol>
        </div>
      ) : !p.supported ? (
        <div class="notice warn">Tämä selain ei tue push-ilmoituksia.</div>
      ) : !p.vapidConfigured ? (
        <div class="notice warn">VAPID-avainta ei ole asetettu (VITE_VAPID_PUBLIC_KEY).</div>
      ) : (
        <>
          <p class="muted">
            {permission === "denied"
              ? "Ilmoitukset on estetty selaimen asetuksista. Salli ne sivuston asetuksista ja palaa tähän."
              : subscribed
              ? "Ilmoitukset ovat käytössä tällä laitteella."
              : "Saat ilmoituksen, kun hälytyssääntö täyttyy. Hyväksy lupa seuraavassa ikkunassa."}
          </p>
          <div class="actions">
            {subscribed
              ? <button class="btn" disabled={busy} onClick={disable}>Poista käytöstä tällä laitteella</button>
              : <button class="btn primary" disabled={busy || permission === "denied"} onClick={enable}>Salli ilmoitukset</button>}
            <button class="btn" disabled={busy || !subscribed} onClick={test}>Testaa ilmoitus</button>
          </div>
        </>
      )}
    </section>
  );
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);

function QuietHoursSection() {
  const [h, setH] = useState<{ id: string; quiet_enabled: boolean; quiet_start: number; quiet_end: number } | null>(null);
  useEffect(() => {
    supabase.from("households").select("id, quiet_enabled, quiet_start, quiet_end").maybeSingle().then(({ data }) => setH(data));
  }, []);
  if (!h) return null;
  const save = async (patch: Partial<typeof h>) => {
    const next = { ...h, ...patch };
    setH(next);
    const { error } = await supabase.from("households").update(patch).eq("id", h.id);
    toast(error ? error.message : "Hiljaiset tunnit tallennettu");
  };
  return (
    <section class="section" aria-labelledby="h-quiet">
      <h2 id="h-quiet">Hiljaiset tunnit</h2>
      <label class="check">
        <input type="checkbox" checked={h.quiet_enabled} onChange={(e) => save({ quiet_enabled: (e.target as HTMLInputElement).checked })} />
        Ei ilmoituksia yöllä
      </label>
      {h.quiet_enabled && (
        <div class="row">
          <label class="field"><span>Alkaa</span>
            <select value={h.quiet_start} onChange={(e) => save({ quiet_start: Number((e.target as HTMLSelectElement).value) })}>
              {HOURS.map((x) => <option value={x}>{String(x).padStart(2, "0")}.00</option>)}
            </select>
          </label>
          <label class="field"><span>Päättyy</span>
            <select value={h.quiet_end} onChange={(e) => save({ quiet_end: Number((e.target as HTMLSelectElement).value) })}>
              {HOURS.map((x) => <option value={x}>{String(x).padStart(2, "0")}.00</option>)}
            </select>
          </label>
        </div>
      )}
      <p class="meta">
        Hiljaisina tunteina syntyneet hälytykset tulevat aamulla yhtenä ilmoituksena. Hinnat haetaan silti normaalisti.
        Kampanjoiden aikana tavoitehinnan alitus ja uusi alin hinta ilmoitetaan heti myös yöllä, koska tarjoukset alkavat usein keskiyöllä.
      </p>
    </section>
  );
}

function AlertRulesSection() {
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [saved, setSaved] = useState<Rules>(DEFAULT_RULES);
  const [r, setR] = useState<Rules>(DEFAULT_RULES);
  const [custom, setCustom] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    supabase.from("households").select("id, default_rules").maybeSingle().then(({ data }) => {
      if (!data) return;
      setHouseholdId(data.id);
      const m = mergeRules(data.default_rules);
      setSaved(m);
      setR(m);
    });
    supabase.from("wish_items").select("id", { count: "exact", head: true }).neq("rules", "{}").is("deleted_at", null).then(({ count }) => setCustom(count ?? 0));
  }, []);

  const save = async (next: Rules, msg: string) => {
    if (!householdId) return;
    setBusy(true);
    const { error } = await supabase.from("households").update({ default_rules: diffRules(next, DEFAULT_RULES) }).eq("id", householdId);
    setBusy(false);
    if (error) return toast(error.message);
    setSaved(next);
    setR(next);
    toast(msg);
  };
  const dirty = JSON.stringify(r) !== JSON.stringify(saved);

  return (
    <section class="section" aria-labelledby="h-rules">
      <h2 id="h-rules">Hälytykset</h2>
      <p class="muted">
        Yleiset säännöt koskevat kaikkia tuotteita, joille ei ole tehty omia sääntöjä. Nyt käytössä: {rulesSummary(saved)}.
        {custom ? ` Omat säännöt: ${custom} ${custom === 1 ? "tuote" : "tuotetta"}.` : ""}
      </p>
      <details class="panel">
        <summary>Muokkaa yleisiä sääntöjä</summary>
        <form class="stack" onSubmit={(e) => { e.preventDefault(); save(r, "Yleiset säännöt tallennettu"); }}>
          <RulesForm value={r} onChange={setR} />
          <div class="actions">
            <button class="btn primary" disabled={busy || !dirty}>Tallenna</button>
            <button type="button" class="btn ghost" disabled={busy} onClick={() => save(DEFAULT_RULES, "Palautettu oletussääntöihin")}>Palauta oletukset</button>
          </div>
        </form>
      </details>
      <MutedSellers />
    </section>
  );
}

/** Shops muted from alerts (set from a shop row on the item page with "Älä hälytä"). */
function MutedSellers() {
  const [h, setH] = useState<{ id: string; muted_sellers: string[] } | null>(null);
  useEffect(() => {
    supabase.from("households").select("id, muted_sellers").maybeSingle().then(({ data }) => setH(data));
  }, []);
  if (!h || h.muted_sellers.length === 0) return null;
  const unmute = async (name: string) => {
    const next = h.muted_sellers.filter((m) => m !== name);
    const { error } = await supabase.from("households").update({ muted_sellers: next }).eq("id", h.id);
    if (error) return toast(error.message);
    setH({ ...h, muted_sellers: next });
    toast(`${name}: hälytykset taas käytössä`);
  };
  return (
    <div class="stack-sm">
      <h3>Ei hälytyksiä näistä kaupoista</h3>
      <div class="tag-list">
        {h.muted_sellers.map((m) => (
          <span class="tag" key={m}>
            {m}
            <button type="button" class="tag-remove" onClick={() => unmute(m)} aria-label={`Hälytä taas: ${m}`}>×</button>
          </span>
        ))}
      </div>
      <p class="meta">Hinnat näkyvät edelleen. Kaupan saa hiljennettyä tuotteen hintataulukosta (Älä hälytä).</p>
    </div>
  );
}

function HouseholdSection() {
  const [members, setMembers] = useState<{ user_id: string; email: string | null }[]>([]);
  useEffect(() => {
    supabase.from("household_members").select("user_id, email").order("joined_at").then(({ data }) => setMembers(data ?? []));
  }, []);
  if (members.length === 0) return null;
  const me = session.value?.user.id;
  return (
    <section class="section" aria-labelledby="h-household">
      <h2 id="h-household">Jaettu kotitalous</h2>
      <p class="muted">Kaikki jäsenet näkevät ja muokkaavat samaa toivelistaa. Ilmoitukset tulevat jokaisen omille laitteille, ja luettu-tila on henkilökohtainen.</p>
      <ul class="stack-sm" style="margin:0;padding-left:20px">
        {members.map((m) => <li key={m.user_id}>{m.email ?? m.user_id}{m.user_id === me ? " (sinä)" : ""}</li>)}
      </ul>
      <p class="meta">Uusi jäsen: luo käyttäjä Supabasen hallintapaneelissa (Authentication → Users → Add user). Hän liittyy tähän kotitalouteen automaattisesti.</p>
    </section>
  );
}

function IntervalSection() {
  const [household, setHousehold] = useState<Household | null>(null);
  const [busy, setBusy] = useState(false);
  const value = household?.fetch_interval_minutes ?? null;

  useEffect(() => {
    supabase.from("households").select("id, name, fetch_interval_minutes").maybeSingle().then(({ data }) =>
      setHousehold(data as Household | null)
    );
  }, []);

  const change = async (min: number) => {
    if (!household) return;
    setHousehold({ ...household, fetch_interval_minutes: min });
    const { error } = await supabase.from("households").update({ fetch_interval_minutes: min }).eq("id", household.id);
    toast(error ? error.message : "Hakutiheys tallennettu");
  };

  const fetchAll = async () => {
    setBusy(true);
    try {
      const r = await invoke<{ links: number; ok?: number; fail?: number; deferred?: number }>("fetch-prices", {});
      toast(`Haettu ${r.ok ?? 0}/${r.links} linkkiä${r.fail ? `, ${r.fail} epäonnistui` : ""}${r.deferred ? `, ${r.deferred} siirtyi seuraavaan ajoon` : ""}`);
      dataVersion.value++;
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="section" aria-labelledby="h-int">
      <h2 id="h-int">Hakutiheys</h2>
      <fieldset class="stack-sm" style="border:0;padding:0;margin:0">
        <legend class="visually-hidden">Kuinka usein hinnat haetaan</legend>
        {INTERVALS.map((o) => (
          <label class="check" key={o.min}>
            <input type="radio" name="interval" checked={value === o.min} onChange={() => change(o.min)} />
            <span>{o.label}{o.hint && <span class="meta"> · {o.hint}</span>}</span>
          </label>
        ))}
      </fieldset>
      <p class="meta">Kampanjoiden aikana kauppojen hinnat haetaan tiheämmin (ks. Kampanjat alla). Vertailusivut haetaan aina enintään 4 tunnin välein (hinta.fi 6 h) ja muutama sivu kerrallaan. Ajastus tarkistaa 15 minuutin välein, onko jokin linkki erääntynyt.</p>
      <button class="btn" disabled={busy} onClick={fetchAll}>{busy ? "Haetaan…" : "Hae kaikki nyt"}</button>
    </section>
  );
}

function LinkRepairSection() {
  return (
    <section class="section stack-sm" aria-labelledby="h-fix">
      <h2 id="h-fix">Linkkien korjaus</h2>
      <p class="meta">
        Sama tuote kahdesti (yhdistä), linkit, jotka näyttävät eri tuotteelta (koko, kapasiteetti, väri, EAN), kaupat,
        joilta puuttuu suora linkki, ja rikkinäiset linkit. Haku avautuu kaupan sivuille, ja kopioitu tuotelinkki
        liitetään takaisin.
      </p>
      <a class="btn" href="#/links" style="align-self:flex-start">Avaa lista</a>
    </section>
  );
}

function ShopsSection() {
  const [shops, setShops] = useState<Shop[]>([]);
  const load = () => supabase.from("shops").select("*").order("domain").then(({ data }) => setShops((data ?? []) as Shop[]));
  useEffect(() => {
    load();
  }, []);

  const update = async (id: number, patch: Partial<Shop>) => {
    const { error } = await supabase.from("shops").update(patch).eq("id", id);
    if (error) toast(error.message);
    else load();
  };

  if (shops.length === 0) return null;
  return (
    <section class="section" aria-labelledby="h-shops">
      <h2 id="h-shops">Kaupat</h2>
      <p class="meta">Kauppa lisätään automaattisesti ensimmäisen linkin yhteydessä.</p>
      <div>
        {shops.map((s) => (
          <details class="panel" key={s.id}>
            <summary>
              <span style="flex:1;min-width:0">
                {s.name ?? s.domain}
                <span class="meta" style="font-family:var(--font-body);font-weight:400">
                  {" · "}{s.strategy === "blocked" ? "estää haut" : s.last_error ? "virheitä" : s.last_ok_at ? `ok ${ago(s.last_ok_at)}` : "ei haettu"}
                </span>
              </span>
            </summary>
            <div class="stack">
              <label class="field"><span>Näyttönimi</span>
                <input value={s.name ?? ""} onChange={(e) => update(s.id, { name: (e.target as HTMLInputElement).value.trim() || null })} />
              </label>
              <label class="field"><span>Tila</span>
                <select value={s.strategy} onChange={(e) => update(s.id, { strategy: (e.target as HTMLSelectElement).value as Shop["strategy"] })}>
                  <option value="direct">Haetaan suoraan</option>
                  <option value="aggregator">Hintavertailusivu</option>
                  <option value="blocked">Estää haut (käytä vertailusivua)</option>
                </select>
              </label>
              <label class="field"><span>Viive pyyntöjen välillä (ms)</span>
                <input type="number" min={0} max={60000} step={500} value={s.min_delay_ms}
                  onChange={(e) => update(s.id, { min_delay_ms: Number((e.target as HTMLInputElement).value) })} />
              </label>
              <p class="meta">{s.domain}{s.last_error ? ` · ${s.last_error}` : ""}</p>
              {s.last_probe?.botMarkers?.length ? <p class="meta">Bottiesto: {s.last_probe.botMarkers.join(", ")}</p> : null}
            </div>
          </details>
        ))}
      </div>
    </section>
  );
}

/** One line: is collection working? Same limits as the GitHub watchdog (3 h in a campaign, else 26 h). */
function FetchHealth() {
  const [h, setH] = useState<{ lastOk: string | null; broken: number; paused: { domain: string; until: string }[] } | null>(null);
  useEffect(() => {
    Promise.all([
      supabase.from("product_links").select("last_fetched_at").eq("last_status", "ok")
        .order("last_fetched_at", { ascending: false }).limit(1).maybeSingle(),
      supabase.from("product_links").select("id, wish_items!inner(deleted_at)", { count: "exact", head: true })
        .eq("active", true).not("failing_since", "is", null).is("wish_items.deleted_at", null),
      supabase.from("host_cooldowns").select("domain, until").gt("until", new Date().toISOString()),
    ]).then(([last, broken, paused]) =>
      setH({
        lastOk: last.data?.last_fetched_at ?? null,
        broken: broken.count ?? 0,
        paused: (paused.data ?? []) as { domain: string; until: string }[],
      })
    );
  }, [dataVersion.value]);
  if (!h) return null;
  const c = runningCampaign.value;
  const stale = !h.lastOk || Date.now() - Date.parse(h.lastOk) > (c ? 3 : 26) * 3_600_000;
  const warn = stale || h.broken > 0 || h.paused.length > 0;
  return (
    <p class={warn ? "claim-warn" : "meta"}>
      {warn && <IconAlert width={16} height={16} />}
      <span>
        {h.lastOk ? `Viimeisin onnistunut haku ${ago(h.lastOk)}` : "Ei vielä onnistuneita hakuja"}
        {h.broken === 0 ? " · kaikki linkit toimivat" : h.broken === 1 ? " · 1 linkki ei toimi" : ` · ${h.broken} linkkiä ei toimi`}
        {c ? ` · ${c.name} käynnissä, haku ${intervalLabel(c.fetch_interval_minutes)}` : ""}
        {h.paused.map((p) => ` · ${p.domain} rajoittaa hakuja, jatkuu ${dateTime(p.until)}`).join("")}
      </span>
    </p>
  );
}

function RunsSection() {
  const [runs, setRuns] = useState<FetchRun[]>([]);
  useEffect(() => {
    supabase.from("fetch_runs").select("*").order("started_at", { ascending: false }).limit(10).then(({ data }) =>
      setRuns((data ?? []) as FetchRun[])
    );
  }, [dataVersion.value]);
  if (runs.length === 0) return null;
  return (
    <section class="section" aria-labelledby="h-runs">
      <h2 id="h-runs">Viimeisimmät haut</h2>
      <FetchHealth />
      <div>
        {runs.map((r) => (
          <details class="panel" key={r.id}>
            <summary>
              <span style="flex:1;font-family:var(--font-body);font-size:16px;font-weight:500">
                {dateTime(r.started_at)} · {r.ok_count} ok{r.fail_count ? `, ${r.fail_count} virhettä` : ""}{r.alert_count ? `, ${r.alert_count} hälytystä` : ""}
                <span class="meta"> · {r.trigger === "cron" ? "ajastettu" : "käsin"}</span>
              </span>
            </summary>
            <div class="stack-sm">
              {r.errors.length === 0 ? <p class="meta">Ei virheitä.</p> : r.errors.map((e, i) => (
                <p class="meta" key={i} style="overflow-wrap:anywhere">{e.url}: {e.error}</p>
              ))}
            </div>
          </details>
        ))}
      </div>
    </section>
  );
}

const CAMPAIGN_INTERVALS = [60, 120, 180, 360];

function CampaignsSection() {
  const [list, setList] = useState<Campaign[]>([]);
  const [name, setName] = useState("");
  const [start, setStart] = useState(today());
  const [end, setEnd] = useState(today());
  const [intervalMin, setIntervalMin] = useState(60);
  const load = () => refreshCampaigns().then(setList);
  useEffect(() => {
    load();
  }, []);

  const update = async (id: number, patch: Partial<Campaign>) => {
    const { error } = await supabase.from("campaigns").update(patch).eq("id", id);
    if (error) toast(error.message);
    load();
  };
  const remove = async (c: Campaign) => {
    if (!confirm(`Poistetaanko kampanja "${c.name}"?`)) return;
    const { error } = await supabase.from("campaigns").delete().eq("id", c.id);
    if (error) toast(error.message);
    load();
  };
  const add = async (e: Event) => {
    e.preventDefault();
    if (end < start) return toast("Päättymispäivä on ennen alkua");
    const { error } = await supabase.from("campaigns").insert({ name: name.trim(), starts_on: start, ends_on: end, fetch_interval_minutes: intervalMin });
    if (error) return toast(error.message);
    setName("");
    toast("Kampanja lisätty");
    load();
  };

  const upcoming = list.filter((c) => c.ends_on >= today());
  const past = list.length - upcoming.length;
  return (
    <section class="section" aria-labelledby="h-campaigns">
      <h2 id="h-campaigns">Kampanjat</h2>
      <p class="muted">Kampanjan aikana hinnat haetaan tiheämmin. Muulloin käytetään yllä valittua hakutiheyttä.</p>
      <div class="rows">
        {upcoming.length === 0 && <div class="row-item"><span class="row-main muted">Ei tulevia kampanjoita</span></div>}
        {upcoming.map((c) => (
          <div class="row-item campaign-row" key={c.id}>
            <input type="checkbox" checked={c.active} aria-label={`${c.name} käytössä`}
              onChange={(e) => update(c.id, { active: (e.target as HTMLInputElement).checked })} />
            <span class="row-main">
              <span class="row-name">{c.name}{isRunning(c) && <span class="chip good" style="margin-left:8px">käynnissä</span>}</span>
              <span class="row-sub">{fiDate(c.starts_on)}–{fiDate(c.ends_on)} · {intervalLabel(c.fetch_interval_minutes)}</span>
            </span>
            <button class="icon-btn" aria-label={`Poista ${c.name}`} onClick={() => remove(c)}>
              <IconTrash />
            </button>
          </div>
        ))}
      </div>
      {past > 0 && <p class="meta">{past} päättynyttä kampanjaa piilotettu.</p>}
      <details class="panel">
        <summary>Lisää kampanja</summary>
        <form class="stack" onSubmit={add}>
          <label class="field"><span>Nimi</span>
            <input required maxLength={60} value={name} placeholder="esim. Cyber Monday" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          </label>
          <div class="row">
            <label class="field"><span>Alkaa</span>
              <input type="date" required value={start} onInput={(e) => setStart((e.target as HTMLInputElement).value)} />
            </label>
            <label class="field"><span>Päättyy</span>
              <input type="date" required value={end} onInput={(e) => setEnd((e.target as HTMLInputElement).value)} />
            </label>
          </div>
          <label class="field"><span>Hakutiheys kampanjan aikana</span>
            <select value={intervalMin} onChange={(e) => setIntervalMin(Number((e.target as HTMLSelectElement).value))}>
              {CAMPAIGN_INTERVALS.map((m) => <option value={m}>{intervalLabel(m)}</option>)}
            </select>
          </label>
          <button class="btn primary" disabled={!name.trim()}>Lisää</button>
        </form>
      </details>
    </section>
  );
}

/** Local calendar date of an ISO timestamp, YYYY-MM-DD (compared with campaign days). */
function localDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function PurchasesSection() {
  const [items, setItems] = useState<LoggedPurchase[]>([]);
  const [reviews, setReviews] = useState<Map<number, PurchaseReview>>(new Map());
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  useEffect(() => {
    loadPurchases().then(setItems);
    loadReviews().then(setReviews);
    supabase.from("campaigns").select("*").order("starts_on").then(({ data }) => setCampaigns((data ?? []) as Campaign[]));
  }, [dataVersion.value]);
  if (items.length === 0) return null;

  const saved = (i: LoggedPurchase) => Math.max(0, savingsOf(asBought(i)) ?? 0);
  const total = items.reduce((n, i) => n + saved(i), 0);
  const spent = items.reduce((n, i) => n + spentOf(asBought(i)), 0);
  const verdicts = new Map(items.map((i) => [i.id, reviewPurchase(i.price_cents, i.purchased_at, reviews.get(i.id))]));
  const judged = items.filter((i) => verdicts.get(i.id));
  const best = judged.filter((i) => verdicts.get(i.id)!.kind === "best").length;
  const byCampaign = campaigns
    .map((c) => {
      const inIt = items.filter((i) => { const d = localDay(i.purchased_at); return c.starts_on <= d && d <= c.ends_on; });
      return { c, count: inIt.length, saved: inIt.reduce((n, i) => n + saved(i), 0) };
    })
    .filter((x) => x.count > 0);

  return (
    <section class="section" aria-labelledby="h-purchases">
      <h2 id="h-purchases">Ostokset</h2>
      <p>
        <strong class="saved-total num">Säästit {eur(total)}</strong>
        <span class="muted"> · {items.length} {items.length === 1 ? "ostos" : "ostosta"}, yhteensä {eur(spent)}</span>
      </p>
      <p class="meta">Säästö verrattuna tuotteen tavalliseen hintaan ostohetkellä.</p>
      {judged.length > 0 && (
        <p class="num">{best}/{judged.length} ostosta parhaaseen aikaan (90 pv ennen ja 30 pv jälkeen).</p>
      )}
      {byCampaign.length > 0 && (
        <div class="stack-sm">
          {byCampaign.map(({ c, count, saved: s }) => (
            <p key={c.id} class="num">
              {c.name} {c.starts_on.slice(0, 4)}: {count} {count === 1 ? "ostos" : "ostosta"}, säästit {eur(s)}
            </p>
          ))}
        </div>
      )}
      <details class="panel">
        <summary>Ostetut tuotteet<span class="summary-meta">{items.length}</span></summary>
        <div class="rows">
          {items.map((i) => (
            <a class="row-item" href={`#/item/${i.wish_item_id}`} key={i.id}>
              <span class="row-dot" aria-hidden="true" />
              <span class="row-main">
                <span class="row-name">{i.name}</span>
                <span class="row-sub">
                  <span class="row-price num">{qtyPrefix(asBought(i))}{eur(i.price_cents)}</span>
                  {saved(i) > 0 && <span class="row-delta down num">säästö {eur(saved(i))}</span>}
                  <span class="row-seller">
                    {i.seller ?? ""} · {new Date(i.purchased_at).toLocaleDateString("fi-FI")}{i.open ? "" : " · taas toivelistalla"}
                  </span>
                </span>
                {verdicts.get(i.id) && <span class="row-review num">{verdicts.get(i.id)!.text}</span>}
              </span>
            </a>
          ))}
        </div>
        <p class="meta">Tuotteen sivulla: Seuraa uudelleen palauttaa sen toivelistalle (ostos säilyy tässä), Poista ostoksista siirtää sen roskakoriin.</p>
      </details>
    </section>
  );
}

type TrashRow = { id: string; name: string; deleted_at: string; purchased_at: string | null };

function TrashSection() {
  const [rows, setRows] = useState<TrashRow[]>([]);
  const load = () =>
    supabase.from("wish_items").select("id, name, deleted_at, purchased_at").not("deleted_at", "is", null)
      .order("deleted_at", { ascending: false }).then(({ data }) => setRows((data ?? []) as TrashRow[]));
  useEffect(() => {
    load();
  }, [dataVersion.value]);
  if (rows.length === 0) return null;

  const daysLeft = (iso: string) => Math.max(0, TRASH_DAYS - Math.floor((Date.now() - Date.parse(iso)) / 86_400_000));
  const purge = async (r: TrashRow) => {
    if (!confirm(`Poistetaanko "${r.name}" pysyvästi? Hintahistoria häviää.`)) return;
    const { error } = await supabase.from("wish_items").delete().eq("id", r.id);
    if (error) toast(error.message);
    else { toast("Poistettu pysyvästi"); load(); }
  };

  return (
    <section class="section" aria-labelledby="h-trash">
      <h2 id="h-trash">Poistetut</h2>
      <p class="meta">Poistetut tuotteet säilyvät hintahistorioineen {TRASH_DAYS} päivää, sitten ne poistuvat lopullisesti.</p>
      <div class="rows">
        {rows.map((r) => (
          <div class="row-item" key={r.id}>
            <span class="row-main">
              <span class="row-name">{r.name}</span>
              <span class="row-sub">{r.purchased_at ? "ostettu · " : ""}poistuu {daysLeft(r.deleted_at)} pv kuluttua</span>
            </span>
            <button class="btn small" onClick={async () => { if (await restoreItem(r.id)) toast(`"${r.name}" palautettu`); }}>Palauta</button>
            <button class="icon-btn" aria-label={`Poista ${r.name} pysyvästi`} onClick={() => purge(r)}><IconTrash /></button>
          </div>
        ))}
      </div>
    </section>
  );
}
