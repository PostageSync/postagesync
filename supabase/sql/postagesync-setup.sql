-- ══════════════════════════════════════════════════════
-- PostageSync — Complete Supabase Setup Script
-- Run this in your NEW Supabase project SQL Editor
-- ══════════════════════════════════════════════════════

-- 1. PROFILES TABLE
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  biz_name text,
  plan text default 'none',
  status text default 'inactive',
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
alter table public.profiles enable row level security;
create policy "Users can view own profile" on public.profiles for select using (auth.uid() = id);
create policy "Users can update own profile" on public.profiles for update using (auth.uid() = id);

-- 2. APPROVED USERS TABLE
create table if not exists public.approved_users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  plan text not null check (plan in ('basic','pro','free')),
  status text not null default 'active' check (status in ('active','inactive','cancelled')),
  stripe_customer_id text,
  stripe_subscription_id text,
  granted_by text default 'stripe',
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index if not exists approved_users_email_idx on public.approved_users(email);
alter table public.approved_users enable row level security;
create policy "Users can read own approval" on public.approved_users for select using (lower(auth.jwt()->>'email') = lower(email));

-- 3. COLUMN MAPS TABLE
create table if not exists public.column_maps (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete cascade,
  carrier text not null,
  mapping jsonb not null,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique(user_id, carrier)
);
alter table public.column_maps enable row level security;
create policy "Users can manage own column maps" on public.column_maps for all using (auth.uid() = user_id);

-- 4. RECON RUNS TABLE
create table if not exists public.recon_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete cascade,
  run_at timestamptz default now(),
  summary jsonb not null default '{}',
  rows jsonb not null default '[]'
);
alter table public.recon_runs enable row level security;
create policy "Users can manage own runs" on public.recon_runs for all using (auth.uid() = user_id);

-- 5. DISPUTES TABLE
create table if not exists public.disputes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete cascade,
  carrier text not null,
  shipments jsonb not null default '[]',
  total_disputed numeric not null default 0,
  status text not null default 'pending' check (status in ('pending','resolved','denied')),
  credit_received numeric default 0,
  resolved_at timestamptz,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
alter table public.disputes enable row level security;
create policy "Users can manage own disputes" on public.disputes for all using (auth.uid() = user_id);

-- 6. HANDLE NEW USER TRIGGER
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
    coalesce(approved_plan, 'none'),
    coalesce(approved_status, 'inactive')
  );
  return new;
end;
$$ language plpgsql security definer;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- 7. CHECK USER APPROVAL RPC (bypasses RLS for signup check)
create or replace function public.check_user_approval(user_email text)
returns table(plan text, status text)
language sql
security definer
set search_path = public
as $$
  select plan, status
  from approved_users
  where lower(email) = lower(user_email)
  limit 1;
$$;
grant execute on function public.check_user_approval(text) to anon;
grant execute on function public.check_user_approval(text) to authenticated;

-- ══════════════════════════════════════════════════════
-- MANUAL ACCESS: Add approved users with this query:
-- insert into approved_users (email, plan, status, granted_by)
-- values ('member@email.com', 'pro', 'active', 'manual')
-- on conflict (email) do update set plan='pro', status='active', updated_at=now();
-- ══════════════════════════════════════════════════════
