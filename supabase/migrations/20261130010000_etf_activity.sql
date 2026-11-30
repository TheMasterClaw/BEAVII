-- ITF activity feed (see src/lib/activity/): buys, redemptions, rebalances, weight and fee changes.
-- Public chain data only, decoded from vault events. Written from confirmed transaction receipts and a backfill script.
create table if not exists public.etf_activity (
  id         text primary key,          -- `${tx}:${logIndex}`
  etf        text not null,             -- lowercase 0x vault address
  block      bigint not null,
  log_index  integer not null,
  t          timestamptz not null,
  kind       text not null,
  actor      text,                      -- lowercase 0x address that acted, when there is one
  data       jsonb not null
);
create index if not exists etf_activity_etf_idx on public.etf_activity (etf, block desc, log_index desc);
create index if not exists etf_activity_actor_idx on public.etf_activity (actor, block desc, log_index desc) where actor is not null;
create index if not exists etf_activity_recent_idx on public.etf_activity (block desc, log_index desc);

-- Small key/value table for background job state (the activity backfill cursor and vault allowlist).
create table if not exists public.indexer_state (
  key         text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now()
);

-- Only the server (service role) may touch these tables: RLS on, no policies. Reads go through /api/activity.
alter table public.etf_activity enable row level security;
alter table public.indexer_state enable row level security;
