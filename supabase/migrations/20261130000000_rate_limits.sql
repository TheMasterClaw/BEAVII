-- Fixed-window counters shared by every server instance (see src/lib/rate-limit.ts):
-- agent gateway limits, faucet cooldowns and hourly cap, translate limits.
create table if not exists public.rate_limits (
  key       text primary key,
  count     integer not null,
  reset_at  timestamptz not null
);
create index if not exists rate_limits_reset_idx on public.rate_limits (reset_at);

-- One atomic hit: starts a new window if the old one has ended, else increments it.
create or replace function public.rate_limit_hit(p_key text, p_window_ms integer)
returns table (hits integer, resets_at timestamptz)
language sql
volatile
security definer
set search_path = public
as $$
  insert into public.rate_limits as r (key, count, reset_at)
  values (p_key, 1, now() + make_interval(secs => p_window_ms / 1000.0))
  on conflict (key) do update set
    count    = case when r.reset_at <= now() then 1 else r.count + 1 end,
    reset_at = case when r.reset_at <= now() then excluded.reset_at else r.reset_at end
  returning r.count, r.reset_at;
$$;

-- Expired windows are harmless (the next hit resets them); sweep them so the table stays small.
create or replace function public.rate_limits_sweep()
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.rate_limits where reset_at < now() - interval '1 day';
$$;

-- Server only (service role): RLS on, no policies, and the RPCs are not callable by anon/authenticated.
alter table public.rate_limits enable row level security;
revoke all on function public.rate_limit_hit(text, integer) from public, anon, authenticated;
revoke all on function public.rate_limits_sweep() from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, integer) to service_role;
grant execute on function public.rate_limits_sweep() to service_role;
