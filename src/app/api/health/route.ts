import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { BASE_SEPOLIA_CHAIN_ID, DEPLOYMENT, EXCHANGE_ADDRESS, HAS_EXCHANGE, STOCKS } from '@/config/base-sepolia';
import { STOCK_EXCHANGE_ABI, getBaseSepoliaProvider, multicall } from '@/lib/stock-vault';
import { isAgentAuthorized } from '@/lib/stock-agent';

export const dynamic = 'force-dynamic';

const MIN_AGENT_BALANCE = ethers.parseEther(process.env.MIN_AGENT_BALANCE_ETH ?? '0.005');
const exchangeIface = new ethers.Interface(STOCK_EXCHANGE_ABI);

/**
 * GET /api/health: liveness plus the checks worth alerting on. Returns 503 when any check fails so an
 * uptime monitor can page on status alone.
 * - rpc: the RPC answers, is on Base Sepolia, and its latest block is under 2 minutes old
 * - prices: every listed stock has a price newer than the exchange's maxPriceAge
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

  const stocks = STOCKS.filter((s) => s.address);
  if (HAS_EXCHANGE && stocks.length) {
    try {
      const r = await multicall<bigint>([
        { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'maxPriceAge' },
        ...stocks.map((s) => ({ target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'priceUpdatedAt', args: [s.address] })),
      ]);
      const maxAgeSec = Number(r[0] ?? 0);
      const now = Math.floor(Date.now() / 1000);
      const stale = stocks
        .map((s, i) => ({ symbol: s.symbol, ageSec: now - Number(r[i + 1] ?? 0) }))
        .filter((x) => maxAgeSec > 0 && x.ageSec > maxAgeSec);
      checks.prices = { ok: stale.length === 0, detail: { maxAgeSec, stale } };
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
