import { NextRequest, NextResponse } from 'next/server';
import { HAS_EXCHANGE, IS_DEPLOYED, findStock } from '@/config/base-sepolia';
import { getStockAgentSigner, getStockVault } from '@/lib/stock-vault';
import { isAgentAuthorized as authorized, rebalanceFlagship, syncPrices } from '@/lib/stock-agent';
import { recordNavSnapshots } from '@/lib/nav-history/record';
import { invalidateEtfCache } from '@/lib/etf-cache';
import { autoSetOptionVols, setOptionVols, settleExpiredOptions } from '@/lib/options-agent';
import { syncDividends } from '@/lib/dividend-agent';

export const dynamic = 'force-dynamic';
// Price sync + NAV snapshot (and a first-run history backfill) can outlast the default limit.
export const maxDuration = 60;

/**
 * GET  /api/stocks/agent            -> incremental price sync: only prices that moved >= PRICE_MIN_MOVE_BPS or are older
 *                                       than PRICE_REFRESH_SEC. Every minute from Supabase pg_cron
 *                                       (supabase/migrations/20261212000000_price_sync_cron.sql); the daily 21:15 UTC
 *                                       Vercel cron in vercel.json is the backstop
 *   21:15 UTC is after the US close in both EST (16:15 ET) and EDT (17:15 ET), so stocks get settled closing prices
 *   instead of noisy opening ticks, and Friday's sync lands 15 min after option expiry (Fri 21:00 UTC), settling
 *   expired options on Friday's close. Crypto trades 24/7 and just takes the price at that time. The exchange
 *   allows prices up to 7 days old (maxPriceAge), so a skipped run only delays.
 * GET  /api/stocks/agent?task=dividends -> mirror new underlying dividends onto the DividendOracle, pay them out to ITFs on
 *                                       the Distribute policy, run auto-reinvest. Daily Vercel cron (22:00 UTC).
 * POST /api/stocks/agent { action }  -> "sync-prices" | "rebalance" | "set-weights" (weights: {TSLAc: 2500, ...})
 *                                       | "record-history" (snapshot NAV now + backfill ITFs with no history)
 *                                       | "settle-options" | "set-vols" (vols: {TSLAc: 0.6, ...}) | "auto-vols" (from 30d realised vol)
 *                                       | "sync-dividends" (same as GET ?task=dividends)
 * Every action needs `Authorization: Bearer <STOCK_AGENT_SECRET|CRON_SECRET>`. sync-prices used to be open, but
 * letting anyone choose when the oracle moves enables a deposit -> sync -> withdraw arbitrage (audit F-03).
 * set-weights needs the agent key to own the vault (vault.setWeights is onlyOwner).
 */
export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!HAS_EXCHANGE) return NextResponse.json({ error: 'StockExchange not deployed' }, { status: 503 });
  if (req.nextUrl.searchParams.get('task') === 'dividends') {
    try {
      return NextResponse.json({ ok: true, ...(await syncDividends()) });
    } catch (e) {
      console.error('dividend sync failed', e);
      return NextResponse.json({ error: 'dividend sync failed' }, { status: 500 });
    }
  }
  try {
    const prices = await syncPrices({ onlyChanged: true });
    // Options settle at the first price pushed after expiry, so settle right after each sync. Best effort.
    const options = await settleExpiredOptions().catch((e) => {
      console.error('options: settle after price sync failed', e);
      return { settled: 0, error: 'settle failed' };
    });
    return NextResponse.json({ ok: true, ...prices, options });
  } catch (e) {
    console.error('stock agent cron failed', e);
    return NextResponse.json({ error: 'price sync failed' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!HAS_EXCHANGE) return NextResponse.json({ error: 'StockExchange not deployed' }, { status: 503 });
  const body = (await req.json().catch(() => ({}))) as { action?: string; weights?: Record<string, number>; vols?: Record<string, number> };
  try {
    switch (body.action) {
      case 'sync-prices':
        return NextResponse.json({ ok: true, ...(await syncPrices()) });
      case 'rebalance': {
        if (!IS_DEPLOYED) return NextResponse.json({ error: 'vault not deployed' }, { status: 503 });
        return NextResponse.json({ ok: true, ...(await rebalanceFlagship()) });
      }
      case 'set-weights': {
        if (!IS_DEPLOYED) return NextResponse.json({ error: 'vault not deployed' }, { status: 503 });
        const entries = Object.entries(body.weights ?? {});
        const tokens = entries.map(([sym]) => findStock(sym));
        if (!entries.length || tokens.some((t) => !t)) return NextResponse.json({ error: 'weights must map basket symbols to bps' }, { status: 400 });
        const vault = getStockVault(getStockAgentSigner());
        const tx = await vault.setWeights(tokens.map((t) => t!.address), entries.map(([, w]) => BigInt(Math.round(w))));
        await tx.wait();
        invalidateEtfCache();
        return NextResponse.json({ ok: true, txHash: tx.hash });
      }
      case 'record-history':
        return NextResponse.json({ ok: true, ...(await recordNavSnapshots({ budgetMs: 45_000 })) });
      case 'settle-options':
        return NextResponse.json({ ok: true, ...(await settleExpiredOptions()) });
      case 'set-vols':
        return NextResponse.json({ ok: true, ...(await setOptionVols(body.vols ?? {})) });
      case 'auto-vols':
        return NextResponse.json({ ok: true, ...(await autoSetOptionVols()) });
      case 'sync-dividends':
        return NextResponse.json({ ok: true, ...(await syncDividends()) });
      default:
        return NextResponse.json({ error: 'action must be sync-prices | rebalance | set-weights | record-history | settle-options | set-vols | auto-vols | sync-dividends' }, { status: 400 });
    }
  } catch (e) {
    console.error('stock agent failed', e);
    return NextResponse.json({ error: 'agent action failed' }, { status: 500 });
  }
}
