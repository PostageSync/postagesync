-- PostageSync — close a security gap on the profiles table
-- The original setup lets a signed-in user UPDATE their own profile row, which includes the
-- plan and status columns. A technical user could set their own plan to 'pro'.
-- This trigger keeps plan and status read-only for signed-in users. Your Stripe webhook
-- (service role) and the SQL editor can still change them. Run once. Safe to re-run.

create or replace function public.protect_profile_billing() returns trigger
language plpgsql set search_path = public as $$
begin
  -- current_user is the database role running the update: signed-in users run as 'authenticated'.
  -- The webhook (service_role) and the SQL editor (postgres) run as other roles and are unaffected.
  if current_user in ('authenticated','anon') then
    new.plan   := old.plan;
    new.status := old.status;
  end if;
  return new;
end $$;

drop trigger if exists protect_profile_billing on public.profiles;
create trigger protect_profile_billing before update on public.profiles
  for each row execute function public.protect_profile_billing();
