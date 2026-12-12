/**
 * DEX market data for Base mainnet tokens, from DexScreener (keyless, ~300 req/min, 30 tokens per request).
 * Used to price user-imported launchpad tokens (Clanker, Zora, Virtuals, ...) that CoinMarketCap doesn't track.
 */
const DEXSCREENER = 'https://api.dexscreener.com/tokens/v1/base';
const BATCH = 30;

export interface DexMarket {
  address: string; // lowercase Base mainnet token
  name: string;
  symbol: string;
  priceUsd: number; // liquidity-weighted median across this token's Base pools (see fetchDexMarkets)
  liquidityUsd: number; // USD liquidity of the deepest pool where this token is the base token
  pairCreatedAt: number | null; // unix ms, that pool's creation time
  pairAddress: string;
  dexId: string;
  imageUrl?: string;
}

interface DexPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  priceUsd?: string;
  pairCreatedAt?: number;
  baseToken: { address: string; name: string; symbol: string };
  liquidity?: { usd?: number };
  info?: { imageUrl?: string };
}

/**
 * Market data per token where the token is the base asset (so priceUsd is that token's price). Liquidity, age and
 * pair are those of the deepest pool; the price is the liquidity-weighted median over all its Base pools, so moving it
 * means moving pools holding at least half the token's liquidity, not just one thin pool someone controls.
 */
export async function fetchDexMarkets(addresses: string[], init?: RequestInit): Promise<Map<string, DexMarket>> {
  const out = new Map<string, DexMarket>();
  const pools = new Map<string, { price: number; liq: number }[]>();
  const wanted = [...new Set(addresses.map((a) => a.toLowerCase()))];
  for (let i = 0; i < wanted.length; i += BATCH) {
    const batch = wanted.slice(i, i + BATCH);
    const res = await fetch(`${DEXSCREENER}/${batch.join(',')}`, { cache: 'no-store', ...init });
    if (!res.ok) throw new Error(`DexScreener ${res.status}`);
    const pairs = (await res.json()) as DexPair[];
    for (const p of Array.isArray(pairs) ? pairs : []) {
      const addr = p.baseToken?.address?.toLowerCase();
      const price = Number(p.priceUsd);
      const liq = p.liquidity?.usd ?? 0;
      if (p.chainId !== 'base' || !addr || !batch.includes(addr) || !(price > 0)) continue;
      if (liq > 0) pools.set(addr, [...(pools.get(addr) ?? []), { price, liq }]);
      const prev = out.get(addr);
      if (prev && prev.liquidityUsd >= liq) continue;
      out.set(addr, {
        address: addr,
        name: p.baseToken.name,
        symbol: p.baseToken.symbol,
        priceUsd: price,
        liquidityUsd: liq,
        pairCreatedAt: p.pairCreatedAt ?? null,
        pairAddress: p.pairAddress,
        dexId: p.dexId,
        imageUrl: p.info?.imageUrl,
      });
    }
  }
  for (const [addr, m] of out) {
    const median = weightedMedian(pools.get(addr) ?? []);
    if (median > 0) m.priceUsd = median;
  }
  return out;
}

/** Price at which half the pools' liquidity is priced at or below it. 0 for no pools. */
export function weightedMedian(pools: { price: number; liq: number }[]): number {
  const sorted = [...pools].sort((a, b) => a.price - b.price);
  const half = sorted.reduce((n, p) => n + p.liq, 0) / 2;
  let acc = 0;
  for (const p of sorted) {
    acc += p.liq;
    if (acc >= half) return p.price;
  }
  return 0;
}

/** One OHLCV candle of a Base pool, priced in USD per `token`. t = unix seconds (candle open). */
export interface DexCandle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  volumeUsd: number;
}

const GECKOTERMINAL = 'https://api.geckoterminal.com/api/v2/networks/base/pools';

/**
 * Candles for `token` in `pool` from GeckoTerminal (keyless, ~30 req/min), oldest first. These pools trade 24/7, so a
 * stock's token keeps moving (and has volume) nights and weekends when the underlying exchange is shut.
 */
export async function fetchDexCandles(
  pool: string,
  token: string,
  timeframe: 'minute' | 'hour' | 'day',
  aggregate: number,
  limit: number,
  init?: RequestInit,
): Promise<DexCandle[]> {
  const url = `${GECKOTERMINAL}/${pool.toLowerCase()}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}&currency=usd&token=${token.toLowerCase()}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8_000), ...init });
  if (!res.ok) throw new Error(`GeckoTerminal ${res.status}`);
  const body = (await res.json()) as { data?: { attributes?: { ohlcv_list?: number[][] } } };
  return (body.data?.attributes?.ohlcv_list ?? [])
    .filter((c) => c.length >= 6 && c[4] > 0)
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, volumeUsd: v || 0 }))
    .sort((a, b) => a.t - b.t);
}
