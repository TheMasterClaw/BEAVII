import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { ASSETS, BASE_SEPOLIA_CHAIN_ID, DEPLOYMENT, EXCHANGE_ADDRESS, HAS_EXCHANGE } from '@/config/base-sepolia';
import { STOCK_EXCHANGE_ABI, getBaseSepoliaProvider, multicall } from '@/lib/stock-vault';
import { isAgentAuthorized } from '@/lib/stock-agent';

export const dynamic = 'force-dynamic';

const MIN_AGENT_BALANCE = ethers.parseEther(process.env.MIN_AGENT_BALANCE_ETH ?? '0.005');
const exchangeIface = new ethers.Interface(STOCK_EXCHANGE_ABI);
/** Longest the newest onchain price may be: the per-minute sync re-pushes every price at least hourly. */
const SYNC_MAX_GAP_SEC = Number(process.env.HEALTH_SYNC_MAX_GAP_SEC ?? 2 * 3600);
/** A listed token older than this is one the sync keeps skipping. */
const SYNC_LAG_SEC = Number(process.env.HEALTH_SYNC_LAG_SEC ?? 6 * 3600);

/**
 * GET /api/health: liveness plus the checks worth alerting on. Returns 503 when any check fails so an
 * uptime monitor can page on status alone.
 * - rpc: the RPC answers, is on Base Sepolia, and its latest block is under 2 minutes old
 * - prices: every listed stock and crypto token has a price newer than the exchange's maxPriceAge
 * - sync: the scheduled price sync is running (newest price < 2h old) and reaches every listed token (none > 6h)
 * - agent: the agent wallet can pay for price pushes and rebalances
 * Detailed results are only returned with the agent bearer secret (STOCK_AGENT_SECRET or CRON_SECRET).
 */
export async function GET(req: NextRequest) {
  const checks: Record<string, { ok: boolean; detail?: unknown }> = {};
  const provider = getBaseSepoliaProvider();

  try {
    const [net, block] = await Promise.all([provider.getNetwork(), provider.getBlock('latest')]);
    const lagSec = block ? Math.floor(Date.now() / 1000) - block.timestamp : null;
    checks.rpc = {
      ok: Number(net.chainId) === BASE_SEPOLIA_CHAIN_ID && lagSec !== null && lagSec < 120,
      detail: { chainId: Number(net.chainId), lagSec },
    };
  } catch (e) {
    checks.rpc = { ok: false, detail: (e as Error).message };
  }

  const assets = ASSETS.filter((s) => s.address);
  if (HAS_EXCHANGE && assets.length) {
    try {
      const r = await multicall<bigint | boolean>([
        { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'maxPriceAge' },
        ...assets.flatMap((s) => [
          { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'isListed', args: [s.address] },
          { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'priceUpdatedAt', args: [s.address] },
        ]),
      ]);
      const maxAgeSec = Number(r[0] ?? 0);
      const now = Math.floor(Date.now() / 1000);
      const ages = assets
        .map((s, i) => ({ symbol: s.symbol, listed: r[1 + i * 2] === true, ageSec: now - Number(r[2 + i * 2] ?? 0) }))
        .filter((x) => x.listed)
        .map(({ symbol, ageSec }) => ({ symbol, ageSec }));
      // Past maxPriceAge: cash buys/sells of any ITF holding the token revert with StalePrice.
      const stale = ages.filter((x) => maxAgeSec > 0 && x.ageSec > maxAgeSec);
      checks.prices = { ok: stale.length === 0, detail: { maxAgeSec, stale } };
      // The scheduled sync re-pushes every price at least every PRICE_REFRESH_SEC, so a fresh price somewhere means
      // the schedule runs, and a token past SYNC_LAG_SEC means the sync skips it (a held-back >25% move or a dead
      // price source). Both show up hours before maxPriceAge does.
      const freshestSec = ages.length ? Math.min(...ages.map((x) => x.ageSec)) : null;
      const lagging = ages.filter((x) => x.ageSec > SYNC_LAG_SEC).sort((a, b) => b.ageSec - a.ageSec);
      checks.sync = {
        ok: freshestSec !== null && freshestSec <= SYNC_MAX_GAP_SEC && lagging.length === 0,
        detail: { freshestSec, maxGapSec: SYNC_MAX_GAP_SEC, lagSec: SYNC_LAG_SEC, lagging: lagging.slice(0, 50), laggingCount: lagging.length },
      };
    } catch (e) {
      checks.prices = { ok: false, detail: (e as Error).message };
    }
  }

  if (DEPLOYMENT.agentWallet) {
    try {
      const bal = await provider.getBalance(DEPLOYMENT.agentWallet);
      checks.agent = { ok: bal >= MIN_AGENT_BALANCE, detail: { address: DEPLOYMENT.agentWallet, balanceEth: ethers.formatEther(bal) } };
    } catch (e) {
      checks.agent = { ok: false, detail: (e as Error).message };
    }
  }

  const ok = Object.values(checks).every((c) => c.ok);
  const verbose = isAgentAuthorized(req);
  const body = { ok, checks: Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, verbose ? v : { ok: v.ok }])) };
  return NextResponse.json(body, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}
