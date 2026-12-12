import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { FACTORY_DEPLOYED, readPortfolio, type Portfolio } from '@/lib/etf';
import { limit } from '@/lib/rate-limit';
import { clientIp } from '@/lib/client-ip';

export const dynamic = 'force-dynamic';

/**
 * One read is ~1,450 eth_calls (every ITF plus every catalog token's balance and price) on the public RPC that price
 * sync also uses, so the route is rate-limited per IP. Not cached: after a trade the UI refetches and must see the
 * new balances. Identical requests that arrive while a read is running share it instead.
 */
const PER_IP_PER_MIN = Number(process.env.PORTFOLIO_RATE_PER_MIN ?? 30);
const inFlight = new Map<string, Promise<Portfolio>>();

function readShared(account: string): Promise<Portfolio> {
  const key = account.toLowerCase();
  let p = inFlight.get(key);
  if (!p) {
    p = readPortfolio(account).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
  return p;
}

/** GET /api/portfolio?account=0x..: the account's ITF positions, the ITFs it manages, its tUSDC and wallet tokens. */
export async function GET(req: NextRequest) {
  const account = req.nextUrl.searchParams.get('account');
  if (!account || !ethers.isAddress(account)) return NextResponse.json({ error: 'account must be an address' }, { status: 400 });
  if (!FACTORY_DEPLOYED) return NextResponse.json({ deployed: false, account, cash: 0, positions: [], managed: [], tokens: [] });
  const wait = await limit(`portfolio:ip:${clientIp(req.headers)}`, PER_IP_PER_MIN, 60_000);
  if (wait !== null) {
    return NextResponse.json({ error: `Too many requests. Try again in ${wait}s.` }, { status: 429, headers: { 'Retry-After': String(wait) } });
  }
  try {
    return NextResponse.json({ deployed: true, ...(await readShared(ethers.getAddress(account))) });
  } catch (e) {
    console.error('GET /api/portfolio failed', e);
    return NextResponse.json({ error: 'Failed to read your portfolio from Base Sepolia' }, { status: 502 });
  }
}
