-- Cover images ITF managers upload for their funds (resized in the browser, at most 400 KB, stored as base64).
-- Funds without a row use the built-in cover art. See src/lib/fund-covers/store.ts and /api/etfs/[address]/cover.
create table if not exists public.fund_covers (
  address     text primary key,                 -- lowercase vault address
  mime        text not null check (mime in ('image/webp', 'image/jpeg', 'image/png')),
  data        text not null,                    -- base64 image bytes
  updated_at  timestamptz not null default now(),
  updated_by  text not null                     -- manager wallet that signed the upload
);

-- Only the server (service role) may touch this table: RLS on, no policies. Images are served by the API route.
alter table public.fund_covers enable row level security;
