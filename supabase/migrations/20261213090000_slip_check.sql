-- Automatic slip check: the owner's account name, and what was read from each slip.
alter table public.rooms add column if not exists receiver_name text;

alter table public.payments add column if not exists slip_ref text;
alter table public.payments add column if not exists slip_check jsonb;
alter table public.payments add column if not exists verified_by text;

do $$ begin
  alter table public.payments add constraint payments_verified_by_check check (verified_by in ('auto', 'owner'));
exception when duplicate_object then null; end $$;

create index if not exists idx_payments_slip_ref on public.payments (slip_ref) where slip_ref is not null;
