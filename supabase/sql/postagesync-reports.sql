-- PostageSync — Monthly results email  ·  v2.15.1
-- Run once in the Supabase SQL Editor (after the community scripts). Safe to re-run.

-- 1) Opt-out switch (shown in Settings → Email preferences, and used by the one-click unsubscribe link)
alter table public.community_prefs add column if not exists email_monthly_report boolean not null default true;

-- 2) Ledger so each person gets each month's email only once (even if the schedule fires twice)
create table if not exists public.monthly_reports_sent (
  user_id uuid not null,
  period  text not null,            -- e.g. 2026-12
  sent_at timestamptz not null default now(),
  primary key (user_id, period)
);
alter table public.monthly_reports_sent enable row level security;   -- no policies: only the service role can use it

-- 3) The numbers behind the email: one row per active subscriber for a calendar month (Mountain time).
--    Only the email function (service role) can call this.
create or replace function public.monthly_report_stats(p_year int, p_month int)
returns table (
  user_id uuid, email text, plan text, business_name text, wants_report boolean,
  lifetime_runs bigint, runs bigint, shipments bigint,
  date_min timestamptz, date_max timestamptz,
  net_variance numeric, overcharged bigint,
  carriers jsonb,
  disputes_filed bigint, disputes_amount numeric, credits_count bigint, credits_amount numeric
)
language sql stable security definer set search_path = public, auth as $$
  with bounds as (
    select make_timestamptz(p_year, p_month, 1, 0, 0, 0, 'America/Denver') as s,
           make_timestamptz(p_year, p_month, 1, 0, 0, 0, 'America/Denver') + interval '1 month' as e
  ),
  r as (
    select rr.user_id, rr.id, rr.summary, rr.rows from public.recon_runs rr, bounds b
    where rr.run_at >= b.s and rr.run_at < b.e
  ),
  run_agg as (
    select user_id, count(*) as runs,
           coalesce(sum((summary->>'total')::numeric),0)::bigint as shipments,
           min(nullif(summary->>'date_min','')::timestamptz) as date_min,
           max(nullif(summary->>'date_max','')::timestamptz) as date_max,
           coalesce(sum((summary->>'net_variance')::numeric),0) as net_variance,
           coalesce(sum((summary->>'overcharge')::numeric),0)::bigint as overcharged
    from r group by user_id
  ),
  car as (
    select r.user_id, x->>'carrier' as carrier, count(*) as shipments,
           coalesce(sum(coalesce((x->>'variance')::numeric,0)),0) as variance
    from r, jsonb_array_elements(r.rows) x
    group by r.user_id, x->>'carrier'
  ),
  car_json as (
    select user_id, jsonb_agg(jsonb_build_object('carrier',carrier,'shipments',shipments,'variance',round(variance,2)) order by variance desc) as carriers
    from car group by user_id
  ),
  life as (select user_id, count(*) as n from public.recon_runs group by user_id),
  d_filed as (
    select d.user_id, count(*) as n, coalesce(sum(d.total_disputed),0) as amt from public.disputes d, bounds b
    where d.created_at >= b.s and d.created_at < b.e group by d.user_id
  ),
  d_cred as (
    select d.user_id, count(*) as n, coalesce(sum(d.credit_received),0) as amt from public.disputes d, bounds b
    where d.status = 'resolved' and d.credit_received > 0 and coalesce(d.resolved_at, d.updated_at) >= b.s and coalesce(d.resolved_at, d.updated_at) < b.e
    group by d.user_id
  )
  select p.id, u.email::text, p.plan, coalesce(nullif(p.biz_name,''), nullif(u.raw_user_meta_data->>'biz_name','')), coalesce(cp.email_monthly_report, true),
         coalesce(l.n,0), coalesce(ra.runs,0), coalesce(ra.shipments,0), ra.date_min, ra.date_max,
         coalesce(ra.net_variance,0), coalesce(ra.overcharged,0), coalesce(cj.carriers,'[]'::jsonb),
         coalesce(df.n,0), coalesce(df.amt,0), coalesce(dc.n,0), coalesce(dc.amt,0)
  from public.profiles p
  join auth.users u on u.id = p.id
  left join public.community_prefs cp on cp.user_id = p.id
  left join life l on l.user_id = p.id
  left join run_agg ra on ra.user_id = p.id
  left join car_json cj on cj.user_id = p.id
  left join d_filed df on df.user_id = p.id
  left join d_cred dc on dc.user_id = p.id
  where p.status = 'active' and u.email is not null;
$$;
revoke all on function public.monthly_report_stats(int, int) from public, anon, authenticated;
grant execute on function public.monthly_report_stats(int, int) to service_role;
