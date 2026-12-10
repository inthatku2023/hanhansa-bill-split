-- Hanhansa V7 backend
-- * rooms remember their Service/VAT settings and expire, so short 4-digit codes can be reused
-- * one payment row per member (re-sending a slip replaces the old one)
-- * save_bill() writes a whole bill in one transaction
-- * rate_limit_hit() counts requests per key and time window
-- Safe to run more than once.

alter table public.rooms
  add column if not exists service_enabled boolean,
  add column if not exists service_rate numeric,
  add column if not exists vat_enabled boolean,
  add column if not exists vat_rate numeric,
  add column if not exists published_at timestamptz,
  add column if not exists expires_at timestamptz not null default (now() + interval '14 days');

create unique index if not exists payments_member_id_key on public.payments (member_id);

create table if not exists public.rate_limits (
  key text not null,
  window_start timestamptz not null,
  hits integer not null default 0,
  primary key (key, window_start)
);
alter table public.rate_limits enable row level security;
revoke all on table public.rate_limits from public, anon, authenticated;
grant all on table public.rate_limits to service_role;

create or replace function public.rate_limit_hit(p_key text, p_window_seconds integer, p_increment boolean default true)
returns integer
language plpgsql
set search_path = public
as $$
declare
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  n integer;
begin
  if p_increment then
    insert into rate_limits (key, window_start, hits) values (p_key, w, 1)
    on conflict (key, window_start) do update set hits = rate_limits.hits + 1
    returning hits into n;
  else
    select hits into n from rate_limits where key = p_key and window_start = w;
  end if;
  if random() < 0.01 then
    delete from rate_limits where window_start < now() - interval '1 day';
  end if;
  return coalesce(n, 0);
end
$$;

create or replace function public.save_bill(
  p_room_id uuid,
  p_members text[],
  p_amounts numeric[],
  p_items jsonb,
  p_subtotal numeric,
  p_service numeric,
  p_vat numeric,
  p_grand numeric,
  p_service_enabled boolean,
  p_service_rate numeric,
  p_vat_enabled boolean,
  p_vat_rate numeric
)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_member_ids uuid[] := '{}';
  v_member_id uuid;
  v_item_id uuid;
  v_item jsonb;
  v_eater integer;
begin
  perform 1 from rooms where id = p_room_id for update;
  if not found then
    raise exception 'room_not_found';
  end if;
  if exists (select 1 from members where room_id = p_room_id) then
    raise exception 'already_published';
  end if;

  for i in 1 .. coalesce(array_length(p_members, 1), 0) loop
    -- clock_timestamp() keeps the members in the order they were entered.
    insert into members (room_id, member_name, amount_to_pay, created_at)
    values (p_room_id, p_members[i], p_amounts[i], clock_timestamp())
    returning id into v_member_id;
    v_member_ids := v_member_ids || v_member_id;
  end loop;

  for v_item in select value from jsonb_array_elements(p_items) loop
    insert into items (room_id, item_name, quantity, unit_price, total_price, created_at)
    values (p_room_id, v_item->>'name', 1, (v_item->>'total')::numeric, (v_item->>'total')::numeric, clock_timestamp())
    returning id into v_item_id;
    for v_eater in select value::integer from jsonb_array_elements_text(v_item->'eaters') loop
      insert into item_shares (item_id, member_id, share_amount)
      values (v_item_id, v_member_ids[v_eater + 1], (v_item->>'share')::numeric);
    end loop;
  end loop;

  update rooms set
    subtotal = p_subtotal,
    service_charge = p_service,
    vat = p_vat,
    grand_total = p_grand,
    service_enabled = p_service_enabled,
    service_rate = p_service_rate,
    vat_enabled = p_vat_enabled,
    vat_rate = p_vat_rate,
    published_at = now(),
    updated_at = now()
  where id = p_room_id;
end
$$;

revoke all on function public.rate_limit_hit(text, integer, boolean) from public, anon, authenticated;
revoke all on function public.save_bill(uuid, text[], numeric[], jsonb, numeric, numeric, numeric, numeric, boolean, numeric, boolean, numeric) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, integer, boolean) to service_role;
grant execute on function public.save_bill(uuid, text[], numeric[], jsonb, numeric, numeric, numeric, numeric, boolean, numeric, boolean, numeric) to service_role;
