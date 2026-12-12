-- Per-minute onchain price sync. Vercel Hobby only allows daily crons, so Supabase pg_cron calls the app instead:
-- every minute it sends GET <price_sync_url> with "Authorization: Bearer <price_sync_secret>" through pg_net.
-- The endpoint (/api/stocks/agent) only pushes prices that moved or went stale, so a quiet minute costs no gas.
--
-- The URL and secret live in Supabase Vault, not in this file. Set them once (the secret is the app's CRON_SECRET):
--   select vault.create_secret('https://<your-app>.vercel.app/api/stocks/agent', 'price_sync_url');
--   select vault.create_secret('<CRON_SECRET>', 'price_sync_secret');
-- Until both exist the job does nothing.
--
-- Results: select status_code, left(content, 300), created from net._http_response order by created desc limit 20;
-- Change the rate: select cron.alter_job((select jobid from cron.job where jobname = 'price-sync'), schedule => '*/2 * * * *');
-- Stop:            select cron.unschedule('price-sync');

create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function public.trigger_price_sync() returns bigint
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  u text;
  s text;
begin
  select decrypted_secret into u from vault.decrypted_secrets where name = 'price_sync_url';
  select decrypted_secret into s from vault.decrypted_secrets where name = 'price_sync_secret';
  if u is null or s is null then
    return null;
  end if;
  -- A sync waits for its transactions to confirm; allow up to the route's 60s limit.
  return net.http_get(url := u, headers := jsonb_build_object('Authorization', 'Bearer ' || s), timeout_milliseconds := 60000);
end;
$$;

revoke all on function public.trigger_price_sync() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'price-sync';
select cron.schedule('price-sync', '* * * * *', 'select public.trigger_price_sync()');
