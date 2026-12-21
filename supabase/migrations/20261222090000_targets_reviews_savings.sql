-- Realistic target price, savings checked afterwards, purchase reviews and one spelling per shop.

-- ---------------------------------------------------------------------------
-- Daily lowest in-stock price of the last 90 days: the target suggestion is made of it (lib/targets.ts).
-- Same prices as item_price_stats: no anonymous low of a comparison page.
-- ---------------------------------------------------------------------------
create function public.item_daily_lows(p_item uuid, p_from timestamptz, p_to timestamptz)
returns table (day date, cents int)
language sql stable set search_path = '' as $$
  select date_trunc('day', o.ts)::date, min(o.price_cents)
  from public.product_links l
  join public.shops s on s.id = l.shop_id
  join public.price_observations o on o.product_link_id = l.id
  where l.wish_item_id = p_item
    and o.ts >= p_from and o.ts < p_to
    and o.availability <> 'out_of_stock'
    and not (o.seller = '' and s.strategy = 'aggregator')
  group by 1
  order by 1
$$;
revoke execute on function public.item_daily_lows(uuid, timestamptz, timestamptz) from public, anon;
grant execute on function public.item_daily_lows(uuid, timestamptz, timestamptz) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Savings of an item that was added in the middle of a sale: its "usual price" was the sale price. With under
-- 14 days of prices before the purchase, the usual price is worked out again from the days before it and the
-- 30 days after it, once there are 14 days after. A usual price typed by hand is never touched.
-- ---------------------------------------------------------------------------
alter table public.purchases
  add column ref_first_cents int,        -- the usual price first stored, when the check changed it
  add column ref_checked_at timestamptz; -- no more checks: done, not needed, or typed by hand

create function public.recheck_purchase_refs() returns int
language plpgsql set search_path = '' as $$
declare
  r record;
  v_before int;
  v_after int;
  v_ref int;
  v_changed int := 0;
begin
  for r in
    select p.* from public.purchases p
    where p.ref_checked_at is null and p.purchased_at < now() - interval '14 days'
  loop
    select count(*) into v_before
    from public.item_daily_lows(r.wish_item_id, r.purchased_at - interval '90 days', r.purchased_at);
    if v_before >= 14 then
      update public.purchases set ref_checked_at = now() where id = r.id;
      continue;
    end if;
    select count(*) filter (where d.day > r.purchased_at::date),
      round(percentile_cont(0.5) within group (order by d.cents))::int
      into v_after, v_ref
    from public.item_daily_lows(
      r.wish_item_id, r.purchased_at - interval '90 days', least(now(), r.purchased_at + interval '30 days')) d;
    if v_after >= 14 and v_ref is distinct from r.ref_cents then
      update public.purchases set ref_first_cents = coalesce(ref_first_cents, ref_cents), ref_cents = v_ref where id = r.id;
      update public.wish_items set purchased_ref_cents = v_ref where id = r.wish_item_id and purchased_at = r.purchased_at;
      v_changed := v_changed + 1;
    end if;
    if r.purchased_at < now() - interval '30 days' then
      update public.purchases set ref_checked_at = now() where id = r.id;
    end if;
  end loop;
  return v_changed;
end $$;
revoke execute on function public.recheck_purchase_refs() from public, anon, authenticated;

-- A usual price changed by hand stays as it is.
create or replace function public.update_purchase(p_item uuid, p_qty int, p_ref int)
returns void language sql set search_path = '' as $$
  update public.purchases p
  set qty = p_qty, ref_cents = p_ref,
      ref_checked_at = case when p.ref_cents is distinct from p_ref then now() else p.ref_checked_at end,
      ref_first_cents = case when p.ref_cents is distinct from p_ref then null else p.ref_first_cents end
  from public.wish_items w
  where w.id = p_item and p.wish_item_id = w.id and p.purchased_at = w.purchased_at;
  update public.wish_items set purchased_qty = p_qty, purchased_ref_cents = p_ref where id = p_item;
$$;

-- Earlier purchases: one that differs from the calculated usual price was typed by hand.
update public.purchases p set ref_checked_at = now()
where p.ref_cents is distinct from (select s.usual_cents from public.item_price_stats(p.wish_item_id, p.purchased_at) s)
  and (select s.usual_cents from public.item_price_stats(p.wish_item_id, p.purchased_at) s) is not null;

-- ---------------------------------------------------------------------------
-- Purchase review: lowest price in the 90 days before, in the 30 days after, and the best price now.
-- ---------------------------------------------------------------------------
create function public.purchase_reviews(p_item uuid default null)
returns table (
  purchase_id bigint,
  before_cents int, before_ts timestamptz, before_shop text,
  after_cents int, after_ts timestamptz, after_shop text,
  now_cents int
)
language sql stable set search_path = '' as $$
  select p.id, b.price_cents, b.ts, b.shop, a.price_cents, a.ts, a.shop, n.price_cents
  from public.purchases p
  left join lateral (
    select o.price_cents, o.ts,
      case when o.seller = '#history' then o.history_shop else coalesce(nullif(o.seller, ''), s.name, s.domain) end as shop
    from public.product_links l
    join public.shops s on s.id = l.shop_id
    join public.price_observations o on o.product_link_id = l.id
    where l.wish_item_id = p.wish_item_id
      and o.ts >= p.purchased_at - interval '90 days' and o.ts < p.purchased_at
      and o.availability <> 'out_of_stock' and not (o.seller = '' and s.strategy = 'aggregator')
    order by o.price_cents, o.ts desc limit 1
  ) b on true
  left join lateral (
    select o.price_cents, o.ts, coalesce(nullif(o.seller, ''), s.name, s.domain) as shop
    from public.product_links l
    join public.shops s on s.id = l.shop_id
    join public.price_observations o on o.product_link_id = l.id
    where l.wish_item_id = p.wish_item_id
      and o.ts > p.purchased_at and o.ts <= p.purchased_at + interval '30 days'
      and o.seller <> '#history'
      and o.availability <> 'out_of_stock' and not (o.seller = '' and s.strategy = 'aggregator')
    order by o.price_cents, o.ts limit 1
  ) a on true
  left join lateral (
    -- As the best price of v_wish_summary: each tracked shop's latest reading, at most 36 h old.
    select v.price_cents from (
      select distinct on (l.id, o.seller) o.price_cents, o.availability
      from public.product_links l
      join public.shops s on s.id = l.shop_id
      join public.price_observations o on o.product_link_id = l.id
      where l.wish_item_id = p.wish_item_id and l.active
        and (o.seller = '' or l.sellers is null or o.seller = any (l.sellers))
        and o.seller <> '#history' and not (o.seller = '' and s.strategy = 'aggregator')
        and o.ts > now() - interval '36 hours'
      order by l.id, o.seller, o.ts desc
    ) v
    where v.availability <> 'out_of_stock'
    order by v.price_cents limit 1
  ) n on true
  where p_item is null or p.wish_item_id = p_item
$$;
revoke execute on function public.purchase_reviews(uuid) from public, anon;
grant execute on function public.purchase_reviews(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- One spelling per shop in the purchases: "gigantti.fi" and "Gigantti" are the same shop.
-- ---------------------------------------------------------------------------
create function public.shop_key(p_name text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(
    regexp_replace(regexp_replace(lower(trim(p_name)), '^(www|kauppa|shop|store)\.', ''), '\.[a-z]{2,}$', ''),
    '[^[:alnum:]]', '', 'g')
$$;

-- A plain name wins over a domain, and one with capitals over lower case.
create function public.unify_purchase_shops() returns void
language sql set search_path = '' as $$
  with names as (
    select household_id, seller as name from public.purchases where seller is not null
    union
    select household_id, name from public.shops where name is not null
  ), best as (
    select distinct on (household_id, public.shop_key(name)) household_id, public.shop_key(name) as key, name
    from names
    where public.shop_key(name) <> ''
    order by household_id, public.shop_key(name), (name like '%.%'), (name = lower(name)), name
  ), log as (
    update public.purchases p set seller = b.name
    from best b
    where b.household_id = p.household_id and b.key = public.shop_key(p.seller) and p.seller <> b.name
  )
  update public.wish_items w set purchased_seller = b.name
  from best b
  where w.purchased_at is not null and b.household_id = w.household_id
    and b.key = public.shop_key(w.purchased_seller) and w.purchased_seller <> b.name
$$;
revoke execute on function public.unify_purchase_shops() from public, anon;
grant execute on function public.unify_purchase_shops() to authenticated, service_role;

create or replace function public.mark_purchased(p_item uuid, p_at timestamptz, p_price int, p_qty int, p_seller text, p_ref int)
returns void language plpgsql set search_path = '' as $$
begin
  update public.wish_items
  set purchased_at = p_at, purchased_price_cents = p_price, purchased_qty = p_qty,
      purchased_seller = p_seller, purchased_ref_cents = p_ref, active = false
  where id = p_item;
  if not found then raise exception 'item not found'; end if;
  insert into public.purchases (household_id, wish_item_id, purchased_at, price_cents, qty, seller, ref_cents)
  select w.household_id, w.id, p_at, p_price, p_qty, p_seller, p_ref from public.wish_items w where w.id = p_item
  on conflict (wish_item_id, purchased_at) do update
    set price_cents = excluded.price_cents, qty = excluded.qty, seller = excluded.seller, ref_cents = excluded.ref_cents;
  perform public.unify_purchase_shops();
end $$;

-- Now for the purchases so far; the savings check then once a day.
select public.unify_purchase_shops();
select public.recheck_purchase_refs();
select cron.schedule('recheck-savings', '23 4 * * *', $$select public.recheck_purchase_refs();$$);
