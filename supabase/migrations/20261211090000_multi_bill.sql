-- Several bills per room (dine-in and delivery).
-- * items.bill_no says which bill an item came from
-- * rooms.bills keeps each bill's settings and totals (kind, app, fees, discount, ...)
-- * save_room_bills() replaces save_bill()
-- Safe to run more than once.

alter table public.items add column if not exists bill_no smallint not null default 0;
alter table public.rooms add column if not exists bills jsonb;

create or replace function public.save_room_bills(
  p_room_id uuid,
  p_members text[],
  p_amounts numeric[],
  p_items jsonb,
  p_bills jsonb,
  p_subtotal numeric,
  p_service numeric,
  p_vat numeric,
  p_grand numeric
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
    insert into items (room_id, bill_no, item_name, quantity, unit_price, total_price, created_at)
    values (p_room_id, (v_item->>'bill')::smallint, v_item->>'name', 1,
            (v_item->>'total')::numeric, (v_item->>'total')::numeric, clock_timestamp())
    returning id into v_item_id;
    for v_eater in select value::integer from jsonb_array_elements_text(v_item->'eaters') loop
      insert into item_shares (item_id, member_id, share_amount)
      values (v_item_id, v_member_ids[v_eater + 1], (v_item->>'share')::numeric);
    end loop;
  end loop;

  update rooms set
    bills = p_bills,
    subtotal = p_subtotal,
    service_charge = p_service,
    vat = p_vat,
    grand_total = p_grand,
    published_at = now(),
    updated_at = now()
  where id = p_room_id;
end
$$;

revoke all on function public.save_room_bills(uuid, text[], numeric[], jsonb, jsonb, numeric, numeric, numeric, numeric) from public, anon, authenticated;
grant execute on function public.save_room_bills(uuid, text[], numeric[], jsonb, jsonb, numeric, numeric, numeric, numeric) to service_role;

drop function if exists public.save_bill(uuid, text[], numeric[], jsonb, numeric, numeric, numeric, numeric, boolean, numeric, boolean, numeric);
