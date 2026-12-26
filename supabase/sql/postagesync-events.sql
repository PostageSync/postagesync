-- PostageSync — Events (community calendar + monthly live call)  ·  v2.14.1
-- Run once in the Supabase SQL Editor (after the community scripts). Safe to re-run.
-- Members see the event list. The Google Meet link and recording live in a separate table so a
-- Pro-only event's link can't be read by Basic members (enforced by the database, not the page).

create or replace function public.is_pro_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and status = 'active' and plan = 'pro');
$$;

create table if not exists public.community_events (
  id           uuid primary key default gen_random_uuid(),
  title        text not null check (char_length(title) between 3 and 120),
  description  text check (description is null or char_length(description) <= 2000),
  starts_at    timestamptz not null,
  duration_min integer not null default 60 check (duration_min between 15 and 480),
  audience     text not null default 'pro' check (audience in ('all','pro')),
  created_by   uuid not null default auth.uid() references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  notified_at  timestamptz
);
create index if not exists community_events_starts_idx on public.community_events (starts_at);
alter table public.community_events enable row level security;

drop policy if exists "Members read events" on public.community_events;
create policy "Members read events" on public.community_events for select using (public.is_active_member());
drop policy if exists "Admins add events" on public.community_events;
create policy "Admins add events" on public.community_events for insert with check (public.is_community_admin() and created_by = auth.uid());
drop policy if exists "Admins edit events" on public.community_events;
create policy "Admins edit events" on public.community_events for update using (public.is_community_admin()) with check (public.is_community_admin());
drop policy if exists "Admins delete events" on public.community_events;
create policy "Admins delete events" on public.community_events for delete using (public.is_community_admin());

-- Only the email function (service role) may set notified_at
create or replace function public.community_events_guard() returns trigger
language plpgsql as $$
begin
  if current_user in ('authenticated','anon') then
    if tg_op = 'INSERT' then new.notified_at := null;
    else new.notified_at := old.notified_at; new.created_by := old.created_by; end if;
  end if;
  return new;
end $$;
drop trigger if exists community_events_guard on public.community_events;
create trigger community_events_guard before insert or update on public.community_events
  for each row execute function public.community_events_guard();

create table if not exists public.community_event_links (
  event_id      uuid primary key references public.community_events(id) on delete cascade,
  meet_url      text check (meet_url is null or (meet_url ~* '^https://' and char_length(meet_url) <= 500)),
  recording_url text check (recording_url is null or (recording_url ~* '^https://' and char_length(recording_url) <= 500))
);
alter table public.community_event_links enable row level security;

drop policy if exists "Eligible members read links" on public.community_event_links;
create policy "Eligible members read links" on public.community_event_links for select using (
  public.is_community_admin()
  or (public.is_active_member() and (
        public.is_pro_member()
        or exists (select 1 from public.community_events e where e.id = event_id and e.audience = 'all')))
);
drop policy if exists "Admins add links" on public.community_event_links;
create policy "Admins add links" on public.community_event_links for insert with check (public.is_community_admin());
drop policy if exists "Admins edit links" on public.community_event_links;
create policy "Admins edit links" on public.community_event_links for update using (public.is_community_admin()) with check (public.is_community_admin());
drop policy if exists "Admins delete links" on public.community_event_links;
create policy "Admins delete links" on public.community_event_links for delete using (public.is_community_admin());

grant select, insert, update, delete on public.community_events, public.community_event_links to authenticated;
