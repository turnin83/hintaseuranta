-- Long sales: after two weeks the sale price becomes the item's "usual price" and the discount disappears from
-- view. One row per item whose daily low has stayed at least 10 % under its earlier level for 14 days or more:
-- since when, and the earlier level (median of the days before it, at least 14 of the last 90). A single dearer
-- day in between (a shop out of stock) does not end the sale. Once the low price has lasted for over half of
-- the 90 days it is the price level, not a sale.
create function public.long_sales(p_item uuid default null)
returns table (wish_item_id uuid, since date, earlier_cents int)
language sql stable set search_path = '' as $$
  with lows as (
    select w.id, d.day, d.cents
    from public.wish_items w
    cross join lateral public.item_daily_lows(w.id, now() - interval '90 days', now() + interval '1 day') d
    where w.active and w.deleted_at is null and w.purchased_at is null and (p_item is null or w.id = p_item)
  ), level as (
    select l.id, percentile_cont(0.5) within group (order by l.cents) as median from lows l group by l.id
  ), marked as (
    select l.*, l.cents > v.median * 0.9 as normal
    from lows l join level v on v.id = l.id
  ), breaks as (
    select m.*, lag(m.normal) over w as prev, lead(m.normal) over w as next
    from marked m
    window w as (partition by m.id order by m.day)
  ), ended as (
    -- Last day at the normal level; the newest day counts at once, so a finished sale is not shown.
    select b.id, max(b.day) as day from breaks b
    where b.normal and (b.prev or b.next is null or b.next)
    group by b.id
  ), sale as (
    select l.id, min(l.day) as since, e.day as ended
    from lows l join ended e on e.id = l.id
    where l.day > e.day
    group by l.id, e.day
  )
  select s.id, s.since, x.cents
  from sale s
  cross join lateral (
    select round(percentile_cont(0.5) within group (order by l.cents))::int as cents, count(*) as days
    from lows l where l.id = s.id and l.day <= s.ended
  ) x
  where s.since <= current_date - 14 and x.days >= 14
$$;
revoke execute on function public.long_sales(uuid) from public, anon;
grant execute on function public.long_sales(uuid) to authenticated, service_role;
