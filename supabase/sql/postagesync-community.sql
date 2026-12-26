-- PostageSync v2.9 — Community board
-- Run once in the Supabase SQL editor (Project → SQL Editor → New query → paste → Run).
-- Safe to re-run.

-- ── Who can moderate ────────────────────────────────────────────────
-- Admins are added by you in SQL only. There is deliberately NO policy that lets a user insert here.
create table if not exists public.community_admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table public.community_admins enable row level security;
drop policy if exists "Admins can see own admin row" on public.community_admins;
create policy "Admins can see own admin row" on public.community_admins
  for select using (auth.uid() = user_id);

-- Helper functions (security definer so policies can use them)
create or replace function public.is_community_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.community_admins where user_id = auth.uid());
$$;

create or replace function public.is_active_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and status = 'active');
$$;

-- ── Tables ──────────────────────────────────────────────────────────
create table if not exists public.community_posts (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  author_name      text not null default 'Member',
  is_staff         boolean not null default false,
  category         text not null check (category in ('support','tips','ideas','announcements')),
  title            text not null check (char_length(title) between 3 and 150),
  body             text not null check (char_length(body) between 1 and 4000),
  pinned           boolean not null default false,
  locked           boolean not null default false,
  reply_count      integer not null default 0,
  helpful_count    integer not null default 0,
  created_at       timestamptz not null default now(),
  edited_at        timestamptz,
  last_activity_at timestamptz not null default now()
);
create index if not exists community_posts_activity_idx on public.community_posts (pinned desc, last_activity_at desc);
create index if not exists community_posts_cat_idx on public.community_posts (category, last_activity_at desc);

create table if not exists public.community_replies (
  id          uuid primary key default gen_random_uuid(),
  post_id     uuid not null references public.community_posts(id) on delete cascade,
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  author_name text not null default 'Member',
  is_staff    boolean not null default false,
  body        text not null check (char_length(body) between 1 and 3000),
  created_at  timestamptz not null default now()
);
create index if not exists community_replies_post_idx on public.community_replies (post_id, created_at);

create table if not exists public.community_votes (
  post_id    uuid not null references public.community_posts(id) on delete cascade,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

-- ── Triggers: the server decides names, staff badge, counters ───────
create or replace function public.community_before_post() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.user_id := auth.uid();
    new.author_name := coalesce(nullif((select biz_name from public.profiles where id = new.user_id), ''), 'Member');
    new.is_staff := public.is_community_admin();
    if not new.is_staff then new.pinned := false; new.locked := false; end if;
    new.reply_count := 0; new.helpful_count := 0;
    new.created_at := now(); new.last_activity_at := now(); new.edited_at := null;
  else
    -- Counter updates fired by the reply/vote triggers run at a deeper trigger level: let them through.
    if pg_trigger_depth() > 1 then return new; end if;
    -- UPDATE: owners may only change title/body; admins may also pin/lock. Everything else is frozen.
    new.user_id := old.user_id; new.author_name := old.author_name; new.is_staff := old.is_staff;
    new.category := old.category; new.created_at := old.created_at;
    new.reply_count := old.reply_count; new.helpful_count := old.helpful_count;
    new.last_activity_at := old.last_activity_at;
    if not public.is_community_admin() then new.pinned := old.pinned; new.locked := old.locked; end if;
    if new.title is distinct from old.title or new.body is distinct from old.body then new.edited_at := now(); end if;
  end if;
  return new;
end $$;
drop trigger if exists community_before_post on public.community_posts;
create trigger community_before_post before insert or update on public.community_posts
  for each row execute function public.community_before_post();

create or replace function public.community_before_reply() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.user_id := auth.uid();
  new.author_name := coalesce(nullif((select biz_name from public.profiles where id = new.user_id), ''), 'Member');
  new.is_staff := public.is_community_admin();
  new.created_at := now();
  return new;
end $$;
drop trigger if exists community_before_reply on public.community_replies;
create trigger community_before_reply before insert on public.community_replies
  for each row execute function public.community_before_reply();

create or replace function public.community_after_reply() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    update public.community_posts set reply_count = reply_count + 1, last_activity_at = now() where id = new.post_id;
  else
    update public.community_posts set reply_count = greatest(reply_count - 1, 0) where id = old.post_id;
  end if;
  return null;
end $$;
drop trigger if exists community_after_reply on public.community_replies;
create trigger community_after_reply after insert or delete on public.community_replies
  for each row execute function public.community_after_reply();

create or replace function public.community_after_vote() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    update public.community_posts set helpful_count = helpful_count + 1 where id = new.post_id;
  else
    update public.community_posts set helpful_count = greatest(helpful_count - 1, 0) where id = old.post_id;
  end if;
  return null;
end $$;
drop trigger if exists community_after_vote on public.community_votes;
create trigger community_after_vote after insert or delete on public.community_votes
  for each row execute function public.community_after_vote();

-- ── Row level security ──────────────────────────────────────────────
alter table public.community_posts   enable row level security;
alter table public.community_replies enable row level security;
alter table public.community_votes   enable row level security;

-- Posts: only active subscribers can read or write.
drop policy if exists "Members read posts" on public.community_posts;
create policy "Members read posts" on public.community_posts for select using (public.is_active_member());

drop policy if exists "Members create posts" on public.community_posts;
create policy "Members create posts" on public.community_posts for insert
  with check (public.is_active_member() and auth.uid() = user_id
              and (category <> 'announcements' or public.is_community_admin()));

drop policy if exists "Owners and admins edit posts" on public.community_posts;
create policy "Owners and admins edit posts" on public.community_posts for update
  using (public.is_active_member() and (auth.uid() = user_id or public.is_community_admin()))
  with check (auth.uid() = user_id or public.is_community_admin());

drop policy if exists "Owners and admins delete posts" on public.community_posts;
create policy "Owners and admins delete posts" on public.community_posts for delete
  using (auth.uid() = user_id or public.is_community_admin());

-- Replies
drop policy if exists "Members read replies" on public.community_replies;
create policy "Members read replies" on public.community_replies for select using (public.is_active_member());

drop policy if exists "Members reply" on public.community_replies;
create policy "Members reply" on public.community_replies for insert
  with check (public.is_active_member() and auth.uid() = user_id
              and (public.is_community_admin() or not exists
                   (select 1 from public.community_posts p where p.id = post_id and p.locked)));

drop policy if exists "Owners and admins delete replies" on public.community_replies;
create policy "Owners and admins delete replies" on public.community_replies for delete
  using (auth.uid() = user_id or public.is_community_admin());

-- Votes: each person sees and manages only their own
drop policy if exists "Own votes read" on public.community_votes;
create policy "Own votes read" on public.community_votes for select using (auth.uid() = user_id);
drop policy if exists "Own votes add" on public.community_votes;
create policy "Own votes add" on public.community_votes for insert
  with check (public.is_active_member() and auth.uid() = user_id);
drop policy if exists "Own votes remove" on public.community_votes;
create policy "Own votes remove" on public.community_votes for delete using (auth.uid() = user_id);

-- ── Make YOURSELF a moderator (edit the email, then run this line) ──
-- insert into public.community_admins (user_id)
--   select id from auth.users where lower(email) = lower('YOUR_EMAIL_HERE') on conflict do nothing;
