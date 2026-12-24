-- PostageSync v2.6 — Tracking watchlist
-- Run once in the Supabase SQL editor.

create table if not exists public.watchlist (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  tracking_number text not null,
  carrier         text,
  reason          text,
  note            text,
  status          text not null default 'watching' check (status in ('watching','found','closed')),
  created_at      timestamptz not null default now(),
  found_at        timestamptz,
  found_amount    numeric,
  found_carrier   text,
  found_status    text,
  found_detail    text
);

create index if not exists watchlist_user_status_idx on public.watchlist (user_id, status);
create index if not exists watchlist_user_tracking_idx on public.watchlist (user_id, tracking_number);

alter table public.watchlist enable row level security;

drop policy if exists "Users can manage own watchlist" on public.watchlist;
create policy "Users can manage own watchlist" on public.watchlist
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
