-- PostageSync v2.10 — Community upgrade: images, editing replies, email notifications
-- Run AFTER postagesync-community.sql. Safe to re-run.

-- ── Images (private storage bucket) ─────────────────────────────────
alter table public.community_posts   add column if not exists images text[] not null default '{}';
alter table public.community_replies add column if not exists images text[] not null default '{}';
alter table public.community_replies add column if not exists edited_at timestamptz;

alter table public.community_posts   drop constraint if exists community_posts_images_max;
alter table public.community_posts   add constraint community_posts_images_max   check (cardinality(images) <= 4);
alter table public.community_replies drop constraint if exists community_replies_images_max;
alter table public.community_replies add constraint community_replies_images_max check (cardinality(images) <= 4);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('community-images', 'community-images', false, 5242880, array['image/jpeg','image/png','image/webp','image/gif'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
                               allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Members upload own community images" on storage.objects;
create policy "Members upload own community images" on storage.objects for insert to authenticated
  with check (bucket_id = 'community-images' and public.is_active_member()
              and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "Members view community images" on storage.objects;
create policy "Members view community images" on storage.objects for select to authenticated
  using (bucket_id = 'community-images' and public.is_active_member());

drop policy if exists "Owners and admins delete community images" on storage.objects;
create policy "Owners and admins delete community images" on storage.objects for delete to authenticated
  using (bucket_id = 'community-images'
         and ((storage.foldername(name))[1] = auth.uid()::text or public.is_community_admin()));

-- ── Triggers (replace v1 versions: add image-path checks and reply editing) ──
create or replace function public.community_before_post() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.user_id := auth.uid();
    new.author_name := coalesce(nullif((select biz_name from public.profiles where id = new.user_id), ''), 'Member');
    new.is_staff := public.is_community_admin();
    if not new.is_staff then new.pinned := false; new.locked := false; end if;
    if exists (select 1 from unnest(new.images) i where i not like new.user_id::text || '/%') then
      raise exception 'invalid image path';
    end if;
    new.reply_count := 0; new.helpful_count := 0;
    new.created_at := now(); new.last_activity_at := now(); new.edited_at := null;
  else
    -- Counter updates fired by the reply/vote triggers run at a deeper trigger level: let them through.
    if pg_trigger_depth() > 1 then return new; end if;
    -- Owners may only change title/body; admins may also pin/lock. Everything else is frozen.
    new.user_id := old.user_id; new.author_name := old.author_name; new.is_staff := old.is_staff;
    new.category := old.category; new.created_at := old.created_at; new.images := old.images;
    new.reply_count := old.reply_count; new.helpful_count := old.helpful_count;
    new.last_activity_at := old.last_activity_at;
    if not public.is_community_admin() then new.pinned := old.pinned; new.locked := old.locked; end if;
    if new.title is distinct from old.title or new.body is distinct from old.body then new.edited_at := now(); end if;
  end if;
  return new;
end $$;

create or replace function public.community_before_reply() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.user_id := auth.uid();
    new.author_name := coalesce(nullif((select biz_name from public.profiles where id = new.user_id), ''), 'Member');
    new.is_staff := public.is_community_admin();
    if exists (select 1 from unnest(new.images) i where i not like new.user_id::text || '/%') then
      raise exception 'invalid image path';
    end if;
    new.created_at := now(); new.edited_at := null;
  else
    -- Only the text can change
    new.post_id := old.post_id; new.user_id := old.user_id; new.author_name := old.author_name;
    new.is_staff := old.is_staff; new.created_at := old.created_at; new.images := old.images;
    if new.body is distinct from old.body then new.edited_at := now(); end if;
  end if;
  return new;
end $$;
drop trigger if exists community_before_reply on public.community_replies;
create trigger community_before_reply before insert or update on public.community_replies
  for each row execute function public.community_before_reply();

drop policy if exists "Owners edit replies" on public.community_replies;
create policy "Owners edit replies" on public.community_replies for update
  using (public.is_active_member() and auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ── Email notification settings (one row per person, created when they first save) ──
create table if not exists public.community_prefs (
  user_id             uuid primary key references auth.users(id) on delete cascade,
  email_replies       boolean not null default true,   -- replies to posts I wrote or joined
  email_announcements boolean not null default true,   -- staff announcements
  email_new_posts     boolean not null default true,   -- staff only: a member started a new post
  updated_at          timestamptz not null default now()
);
alter table public.community_prefs enable row level security;
drop policy if exists "Own prefs read" on public.community_prefs;
create policy "Own prefs read" on public.community_prefs for select using (auth.uid() = user_id);
drop policy if exists "Own prefs insert" on public.community_prefs;
create policy "Own prefs insert" on public.community_prefs for insert with check (auth.uid() = user_id);
drop policy if exists "Own prefs update" on public.community_prefs;
create policy "Own prefs update" on public.community_prefs for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ── Sent-email ledger: makes sure each reply or post is emailed once ──
-- No policies on purpose: only the Edge Function (service role) can read or write it.
create table if not exists public.community_notifications_sent (
  kind    text not null check (kind in ('reply','post')),
  ref_id  uuid not null,
  sent_at timestamptz not null default now(),
  primary key (kind, ref_id)
);
alter table public.community_notifications_sent enable row level security;
