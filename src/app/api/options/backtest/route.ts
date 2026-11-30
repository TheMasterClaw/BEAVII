import { NextRequest, NextResponse } from 'next/server';
import { findStock } from '@/config/base-sepolia';
import { backtest } from '@/lib/options-backtest';
import { STRATEGIES, type StrategyKey } from '@/lib/options-math';
import { fetchUnderlyingHistory } from '@/lib/stock-history';

export const dynamic = 'force-dynamic';

/**
 * GET /api/options/backtest?symbol=TSLAc&strategy=iron-condor&weeks=1&size=1
 * Runs the strategy every Friday over the past year of the stock's real closes (see src/lib/options-backtest.ts).
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const stock = findStock(q.get('symbol') ?? '');
  const strategy = q.get('strategy') as StrategyKey;
  const weeks = Math.min(Math.max(Math.round(Number(q.get('weeks') ?? 1)), 1), 5);
  const size = Math.min(Math.max(Number(q.get('size') ?? 1) || 1, 0.001), 1000);
  if (!stock) return NextResponse.json({ error: 'unknown symbol' }, { status: 400 });
  if (!STRATEGIES[strategy]) return NextResponse.json({ error: `strategy must be one of ${Object.keys(STRATEGIES).join(', ')}` }, { status: 400 });
  try {
    const closes = await fetchUnderlyingHistory(stock, '1y');
    const r = backtest(closes, strategy, { weeks, size });
    return NextResponse.json(
      {
        symbol: stock.symbol,
        strategy,
        weeks,
        size,
        from: closes[0]?.t ?? null,
        to: closes[closes.length - 1]?.t ?? null,
        ...r,
        trades: r.trades.map((t) => ({
          entryTime: t.entryTime,
          exitTime: t.exitTime,
          entryPrice: t.entryPrice,
          exitPrice: t.exitPrice,
          strikes: t.legs.map((l) => `${l.side === 'long' ? '+' : '-'}${l.strike}${l.isCall ? 'C' : 'P'}`).join(' '),
          vol: t.vol,
          fees: t.fees,
          pnl: t.pnl,
        })),
      },
      { headers: { 'cache-control': 's-maxage=600, stale-while-revalidate=3600' } },
    );
  } catch (e) {
    console.error('GET /api/options/backtest failed', e);
    return NextResponse.json({ error: 'price history unavailable' }, { status: 502 });
  }
}
