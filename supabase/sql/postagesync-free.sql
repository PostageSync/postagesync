-- PostageSync — free first run
-- Anyone can create a free account (email confirmation still required) and run ONE full reconciliation.
-- Free accounts have plan='free' and status='free', NOT 'active'. Every paid feature on the server
-- (Community, Events, announcement emails, monthly report, AI chat) already requires status='active',
-- so free accounts are kept out of them automatically.
-- Also includes the profile-hardening trigger (plan/status read-only for signed-in users). Safe to re-run.

-- 1. One flag on the profile: has this person used their free run?
alter table public.profiles add column if not exists free_run_used boolean not null default false;

-- 2. New signups with no purchase become free accounts (purchases still arrive as active Basic/Pro)
create or replace function public.handle_new_user()
returns trigger as $$
declare
  approved_plan text;
  approved_status text;
begin
  select plan, status into approved_plan, approved_status
  from public.approved_users
  where lower(email) = lower(new.email)
  limit 1;
  insert into public.profiles (id, biz_name, plan, status)
  values (
    new.id,
    new.raw_user_meta_data->>'biz_name',
    coalesce(approved_plan, 'free'),
    coalesce(approved_status, 'free')
  );
  return new;
end;
$$ language plpgsql security definer set search_path = public;

-- 3. Signed-in users can never change their own plan, status or free-run flag
create or replace function public.protect_profile_billing() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user in ('authenticated','anon') then
    new.plan := old.plan;
    new.status := old.status;
    new.free_run_used := old.free_run_used;
  end if;
  return new;
end $$;
drop trigger if exists protect_profile_billing on public.profiles;
create trigger protect_profile_billing before update on public.profiles
  for each row execute function public.protect_profile_billing();

-- 4. The app calls this once when the free run finishes (only works for free accounts)
create or replace function public.use_free_run() returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.profiles set free_run_used = true, updated_at = now()
  where id = auth.uid() and plan = 'free' and status = 'free';
  return found;
end $$;
revoke all on function public.use_free_run() from public, anon;
grant execute on function public.use_free_run() to authenticated;

-- 5. When a free account's email buys a plan, upgrade the profile automatically
--    (works even if the purchase happens before or after the person signs in again)
create or replace function public.upgrade_free_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'active' and new.plan in ('basic','pro') then
    update public.profiles p set plan = new.plan, status = 'active', updated_at = now()
    from auth.users u
    where u.id = p.id and lower(u.email) = lower(new.email) and p.plan = 'free';
  end if;
  return new;
end $$;
drop trigger if exists upgrade_free_profile on public.approved_users;
create trigger upgrade_free_profile after insert or update of plan, status on public.approved_users
  for each row execute function public.upgrade_free_profile();
