import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { EXCHANGE_ADDRESS, HAS_EXCHANGE, findStock } from '@/config/base-sepolia';
import { FACTORY_DEPLOYED, holdersOf } from '@/lib/etf';
import { exchangeIface, multicall } from '@/lib/stock-vault';
import { HISTORY_RANGES, INTRADAY_RANGES, fetchIntradayHistory, fetchUnderlyingHistory, yahooTicker, type HistoryRange, type IntradayRange } from '@/lib/stock-history';

export const dynamic = 'force-dynamic';

/**
 * GET /api/stocks/:symbol[?range=1d|1w|1mo|3mo|1y]  (symbol: AAPLc, tAAPLc, or the token address)
 * -> { stock, onchain: { listed, price, ageSec }, history: { range, ticker, points, volume, volume24h, source, venue }, holders: [...] }
 * 1d/1w are intraday and 24/7: the real token's Base pool (price + USD volume), else extended-hours quotes.
 * 1mo/3mo/1y are the underlying's daily closes (no volume).
 * Each part degrades on its own: a Yahoo outage still returns the onchain data and holders.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await params;
  const raw = decodeURIComponent(symbol);
  const stock = findStock(raw) ?? findStock(raw.replace(/^t/, ''));
  if (!stock?.address) return NextResponse.json({ error: `unknown stock ${raw}` }, { status: 404 });
  const rangeParam = req.nextUrl.searchParams.get('range') ?? '3mo';
  const intraday = rangeParam in INTRADAY_RANGES;
  const range = (intraday || rangeParam in HISTORY_RANGES ? rangeParam : '3mo') as HistoryRange | IntradayRange;

  const [onchain, history, holders] = await Promise.allSettled([
    HAS_EXCHANGE
      ? multicall<bigint | boolean>([
          { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'isListed', args: [stock.address] },
          { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'price', args: [stock.address] },
          { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'priceUpdatedAt', args: [stock.address] },
        ])
      : Promise.resolve([false, null, null]),
    intraday
      ? fetchIntradayHistory(stock, range as IntradayRange)
      : fetchUnderlyingHistory(stock, range as HistoryRange).then((points) => ({ points, volume: [], volume24h: null, source: 'yahoo' as const, venue: 'Yahoo Finance, daily close', pool: null })),
    FACTORY_DEPLOYED ? holdersOf(stock.address) : Promise.resolve([]),
  ]);

  const now = Math.floor(Date.now() / 1000);
  const [listed, price8, updated] = onchain.status === 'fulfilled' ? onchain.value : [null, null, null];
  if (onchain.status === 'rejected') console.error(`GET /api/stocks/${raw}: exchange read failed`, onchain.reason);
  if (holders.status === 'rejected') console.error(`GET /api/stocks/${raw}: holders read failed`, holders.reason);

  return NextResponse.json(
    {
      stock,
      onchain:
        onchain.status === 'fulfilled'
          ? {
              listed: Boolean(listed),
              price: typeof price8 === 'bigint' && price8 > BigInt(0) ? Number(ethers.formatUnits(price8, 8)) : null,
              ageSec: typeof updated === 'bigint' && updated > BigInt(0) ? now - Number(updated) : null,
            }
          : null,
      history: {
        range,
        ticker: yahooTicker(stock),
        ...(history.status === 'fulfilled' ? history.value : { points: [], volume: [], volume24h: null, source: null, venue: null, pool: null }),
        error: history.status === 'rejected' ? 'Market history is unavailable right now' : null,
      },
      holders: holders.status === 'fulfilled' ? holders.value : null,
    },
    { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' } },
  );
}
