-- Base mainnet tokens users imported from launchpads (Clanker, Zora, Virtuals, ...), each with a Base Sepolia test
-- copy listed on the StockExchange so ITFs can hold it. See src/lib/imported-assets/store.ts and src/lib/asset-import.ts.
create table if not exists public.imported_assets (
  mainnet_address text primary key,        -- lowercase Base mainnet token
  address         text not null unique,    -- Base Sepolia B-20 test copy
  symbol          text not null,           -- mainnet symbol
  test_symbol     text not null unique,    -- t<SYMBOL>, unique across stocks, crypto and imports
  name            text not null,
  decimals        int  not null default 18,
  icon_url        text,
  imported_by     text,                    -- wallet that asked for it, if given
  liquidity_usd   double precision,        -- at import time
  created_at      timestamptz not null default now()
);

-- Only the server (service role) may touch this table: RLS on, no policies. Reads go through /api/assets/imported.
alter table public.imported_assets enable row level security;
