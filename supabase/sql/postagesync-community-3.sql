-- PostageSync v2.12 — Community: likes on replies
-- Run AFTER postagesync-community.sql and postagesync-community-2.sql. Safe to re-run.

alter table public.community_replies add column if not exists helpful_count integer not null default 0;

create table if not exists public.community_reply_votes (
  reply_id   uuid not null references public.community_replies(id) on delete cascade,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (reply_id, user_id)
);
alter table public.community_reply_votes enable row level security;

drop policy if exists "Own reply votes read" on public.community_reply_votes;
create policy "Own reply votes read" on public.community_reply_votes for select using (auth.uid() = user_id);
drop policy if exists "Own reply votes add" on public.community_reply_votes;
create policy "Own reply votes add" on public.community_reply_votes for insert
  with check (public.is_active_member() and auth.uid() = user_id);
drop policy if exists "Own reply votes remove" on public.community_reply_votes;
create policy "Own reply votes remove" on public.community_reply_votes for delete using (auth.uid() = user_id);

-- Keep the like count on each reply up to date
create or replace function public.community_after_reply_vote() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    update public.community_replies set helpful_count = helpful_count + 1 where id = new.reply_id;
  else
    update public.community_replies set helpful_count = greatest(helpful_count - 1, 0) where id = old.reply_id;
  end if;
  return null;
end $$;
drop trigger if exists community_after_reply_vote on public.community_reply_votes;
create trigger community_after_reply_vote after insert or delete on public.community_reply_votes
  for each row execute function public.community_after_reply_vote();

-- Replace the reply guard so people cannot edit the like count themselves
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
    new.created_at := now(); new.edited_at := null; new.helpful_count := 0;
  else
    -- Like-count updates fired by the vote trigger run at a deeper trigger level: let them through.
    if pg_trigger_depth() > 1 then return new; end if;
    -- Only the text can change
    new.post_id := old.post_id; new.user_id := old.user_id; new.author_name := old.author_name;
    new.is_staff := old.is_staff; new.created_at := old.created_at; new.images := old.images;
    new.helpful_count := old.helpful_count;
    if new.body is distinct from old.body then new.edited_at := now(); end if;
  end if;
  return new;
end $$;
