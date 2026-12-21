-- Savings after a long sale. A sale that has lasted over half of the 30 days before the purchase becomes the
-- "usual price" itself, and the savings show 0 €. When the price goes back up after the purchase, it was a
-- sale: the usual price is then the lower of the medians of the 90 days before and the 30 days after.
create or replace function public.recheck_purchase_refs() returns int
language plpgsql set search_path = '' as $$
declare
  r record;
  v_days_before int;
  v_days_after int;
  v_before int;
  v_after int;
  v_all int;
  v_ref int;
  v_changed int := 0;
begin
  for r in
    select p.*, coalesce(p.ref_first_cents, p.ref_cents) as base from public.purchases p
    where p.ref_checked_at is null and p.purchased_at < now() - interval '14 days'
  loop
    select
      count(*) filter (where d.day <= r.purchased_at::date),
      count(*) filter (where d.day > r.purchased_at::date),
      round(percentile_cont(0.5) within group (order by d.cents) filter (where d.day <= r.purchased_at::date))::int,
      round(percentile_cont(0.5) within group (order by d.cents) filter (where d.day > r.purchased_at::date))::int,
      round(percentile_cont(0.5) within group (order by d.cents))::int
      into v_days_before, v_days_after, v_before, v_after, v_all
    from public.item_daily_lows(
      r.wish_item_id, r.purchased_at - interval '90 days', least(now(), r.purchased_at + interval '30 days')) d;

    v_ref := r.base;
    if v_days_after >= 14 then
      if v_days_before < 14 then
        v_ref := v_all; -- too few prices before the purchase to know better
      elsif r.base is null or least(v_before, v_after) > r.base * 1.02 then
        v_ref := least(v_before, v_after);
      end if;
    end if;

    if v_ref is distinct from r.ref_cents then
      update public.purchases
      set ref_cents = v_ref, ref_first_cents = case when v_ref is distinct from r.base then r.base end
      where id = r.id;
      update public.wish_items set purchased_ref_cents = v_ref where id = r.wish_item_id and purchased_at = r.purchased_at;
      v_changed := v_changed + 1;
    end if;
    if r.purchased_at < now() - interval '30 days' then
      update public.purchases set ref_checked_at = now() where id = r.id;
    end if;
  end loop;
  return v_changed;
end $$;

-- Check the purchases so far again, except a usual price typed by hand (it differs from the calculated one).
update public.purchases p set ref_checked_at = null
where p.ref_checked_at is not null and p.ref_first_cents is null
  and p.ref_cents = (select s.usual_cents from public.item_price_stats(p.wish_item_id, p.purchased_at) s);
select public.recheck_purchase_refs();
