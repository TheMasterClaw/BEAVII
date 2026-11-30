import { NextRequest, NextResponse } from 'next/server';
import { findStock } from '@/config/base-sepolia';
import { ivRank, volStats } from '@/lib/options-vol';

export const dynamic = 'force-dynamic';

/**
 * GET /api/options/vol?symbol=TSLAc[&iv=0.6]
 * Realised volatility (10/30/90 day), the past year of rolling 30-day realised vol, and IV rank / percentile of `iv`
 * (the vol the pool prices at) against that history.
 */
export async function GET(req: NextRequest) {
  const stock = findStock(req.nextUrl.searchParams.get('symbol') ?? '');
  if (!stock) return NextResponse.json({ error: 'unknown symbol' }, { status: 400 });
  const iv = Number(req.nextUrl.searchParams.get('iv'));
  try {
    const st = await volStats(stock);
    const rank = Number.isFinite(iv) && iv > 0 ? ivRank(iv, st.history) : null;
    // ~weekly points are enough for a sparkline
    const step = Math.max(1, Math.floor(st.history.length / 52));
    return NextResponse.json(
      {
        symbol: stock.symbol,
        realized10: st.realized10,
        realized30: st.realized30,
        realized90: st.realized90,
        history: st.history.filter((_, i) => i % step === 0 || i === st.history.length - 1),
        iv: rank ? iv : null,
        ivRank: rank?.rank ?? null,
        ivPercentile: rank?.percentile ?? null,
        yearLow: rank?.low ?? null,
        yearHigh: rank?.high ?? null,
      },
      { headers: { 'cache-control': 's-maxage=600, stale-while-revalidate=3600' } },
    );
  } catch (e) {
    console.error('GET /api/options/vol failed', e);
    return NextResponse.json({ error: 'price history unavailable' }, { status: 502 });
  }
}
