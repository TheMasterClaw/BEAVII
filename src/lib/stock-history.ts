/**
 * Daily price history for a test stock's real-world underlying (Yahoo Finance chart API, keyless), scaled by the
 * token multiplier so it is in USD per token like every other price in the app. Server-side, cached per instance.
 * Market data only, for context: the onchain exchange price is what ITFs actually trade at.
 */
import { underlyingTicker } from '@/lib/stock-prices-core.mjs';
import type { TestStock } from '@/config/base-sepolia';
import { fetchDexCandles, fetchDexMarkets } from '@/lib/dex-price';

export const HISTORY_RANGES = { '1mo': 31, '3mo': 92, '1y': 366 } as const;
export type HistoryRange = keyof typeof HISTORY_RANGES;

const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; points: { t: number; v: number }[] }>();

export const yahooTicker = (s: Pick<TestStock, 'symbol' | 'kind'>) => (s.kind === 'crypto' ? `${s.symbol}-USD` : underlyingTicker(s.symbol));

export async function fetchUnderlyingHistory(stock: TestStock, range: HistoryRange): Promise<{ t: number; v: number }[]> {
  const ticker = yahooTicker(stock);
  const key = `${ticker}:${range}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.points;
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=${range}&interval=1d`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`price history ${res.status}`);
  const body = (await res.json()) as {
    chart?: { result?: { meta?: { currency?: string }; timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] };
  };
  const r = body.chart?.result?.[0];
  if (!r || r.meta?.currency !== 'USD') return [];
  const closes = r.indicators?.quote?.[0]?.close ?? [];
  const m = stock.multiplier || 1;
  const points = (r.timestamp ?? []).flatMap((t, i) => (closes[i] != null && closes[i]! > 0 ? [{ t, v: closes[i]! * m }] : []));
  cache.set(key, { at: Date.now(), points });
  if (cache.size > 2_000) cache.delete(cache.keys().next().value as string);
  return points;
}

/**
 * Intraday ranges. Tokenized stocks trade around the clock on Base, so these come from the real token's deepest Base
 * pool (24 hours of price and volume), falling back to the underlying's extended-hours quotes where no pool is deep
 * enough. Crypto uses Yahoo's 24/7 pair directly.
 */
export const INTRADAY_RANGES = {
  '1d': { windowSec: 24 * 3600, dex: { timeframe: 'minute', aggregate: 15, limit: 96 }, yahoo: { range: '2d', interval: '5m' } },
  '1w': { windowSec: 7 * 24 * 3600, dex: { timeframe: 'hour', aggregate: 1, limit: 168 }, yahoo: { range: '7d', interval: '30m' } },
} as const;
export type IntradayRange = keyof typeof INTRADAY_RANGES;

/** A pool shallower than this is too easy to push around to stand in for the stock's price. */
export const MIN_CHART_POOL_LIQUIDITY_USD = 25_000;

export interface IntradayHistory {
  points: { t: number; v: number }[];
  /** USD traded per point's interval (same timestamps as points). */
  volume: { t: number; v: number }[];
  /** Sum of the last 24 hours of `volume`. */
  volume24h: number | null;
  source: 'dex' | 'yahoo';
  /** Where the numbers come from, for the caption ("Aerodrome pool on Base", "Yahoo Finance, extended hours"). */
  venue: string;
  pool: string | null;
}

const INTRADAY_TTL_MS = 2 * 60 * 1000;
/** GeckoTerminal's keyless limit is ~30 req/min; when it throttles, the last good pool history is served up to this old. */
const DEX_STALE_MS = 30 * 60 * 1000;
const dexCache = new Map<string, { at: number; h: IntradayHistory | null }>();
const yahooCache = new Map<string, { at: number; h: IntradayHistory }>();

const remember = <V,>(m: Map<string, V>, k: string, v: V) => {
  m.set(k, v);
  if (m.size > 2_000) m.delete(m.keys().next().value as string);
};

/** Pool history (null: no pool deep enough), cached; on an upstream error the last good result if recent enough. */
async function cachedDexHistory(mainnetAddress: string, range: IntradayRange): Promise<IntradayHistory | null> {
  const key = `${mainnetAddress.toLowerCase()}:${range}`;
  const hit = dexCache.get(key);
  if (hit && Date.now() - hit.at < INTRADAY_TTL_MS) return hit.h;
  try {
    const h = await dexHistory(mainnetAddress, range);
    remember(dexCache, key, { at: Date.now(), h });
    return h;
  } catch (e) {
    console.warn(`intraday: pool history for ${mainnetAddress} unavailable`, (e as Error).message);
    return hit && Date.now() - hit.at < DEX_STALE_MS ? hit.h : null;
  }
}

async function cachedYahooIntraday(stock: TestStock, range: IntradayRange): Promise<IntradayHistory> {
  const key = `${stock.symbol}:${range}`;
  const hit = yahooCache.get(key);
  if (hit && Date.now() - hit.at < INTRADAY_TTL_MS) return hit.h;
  const h = await yahooIntraday(stock, range);
  remember(yahooCache, key, { at: Date.now(), h });
  return h;
}

export async function fetchIntradayHistory(stock: TestStock, range: IntradayRange): Promise<IntradayHistory> {
  const raw = (stock.kind !== 'crypto' && stock.mainnetAddress ? await cachedDexHistory(stock.mainnetAddress, range) : null) ?? (await cachedYahooIntraday(stock, range));
  // Exactly the window: thin pools skip intervals with no trades (so N candles reach further back), and Yahoo's day
  // ranges are calendar days.
  const since = Date.now() / 1000 - INTRADAY_RANGES[range].windowSec;
  const points = raw.points.filter((p) => p.t >= since);
  const volume = raw.volume.filter((p) => p.t >= since);
  return { ...raw, points, volume, volume24h: sumLast24h(volume) };
}

const sumLast24h = (vol: { t: number; v: number }[]) => {
  if (!vol.length) return null;
  const since = Date.now() / 1000 - 24 * 3600;
  return vol.reduce((a, p) => (p.t > since ? a + p.v : a), 0);
};

const DEX_NAMES: Record<string, string> = { aerodrome: 'Aerodrome', aero: 'Aerodrome', uniswap: 'Uniswap', pancakeswap: 'PancakeSwap' };

async function dexHistory(mainnetAddress: string, range: IntradayRange): Promise<IntradayHistory | null> {
  const token = mainnetAddress.toLowerCase();
  const market = (await fetchDexMarkets([token])).get(token);
  if (!market || market.liquidityUsd < MIN_CHART_POOL_LIQUIDITY_USD) return null;
  const { timeframe, aggregate, limit } = INTRADAY_RANGES[range].dex;
  const candles = await fetchDexCandles(market.pairAddress, token, timeframe, aggregate, limit);
  if (candles.length < 2) return null;
  // GeckoTerminal leaves out intervals with no trades; the line just joins across them, and volume there is 0.
  const volume = candles.map((c) => ({ t: c.t, v: c.volumeUsd }));
  return {
    points: candles.map((c) => ({ t: c.t, v: c.c })),
    volume,
    volume24h: sumLast24h(volume),
    source: 'dex',
    venue: `${DEX_NAMES[market.dexId] ?? market.dexId} pool on Base`,
    pool: market.pairAddress,
  };
}

async function yahooIntraday(stock: TestStock, range: IntradayRange): Promise<IntradayHistory> {
  const { range: r, interval } = INTRADAY_RANGES[range].yahoo;
  const ticker = yahooTicker(stock);
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=${r}&interval=${interval}&includePrePost=true`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`price history ${res.status}`);
  const body = (await res.json()) as {
    chart?: { result?: { meta?: { currency?: string }; timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[]; volume?: (number | null)[] }[] } }[] };
  };
  const res0 = body.chart?.result?.[0];
  const empty: IntradayHistory = { points: [], volume: [], volume24h: null, source: 'yahoo', venue: 'Yahoo Finance', pool: null };
  if (!res0 || res0.meta?.currency !== 'USD') return empty;
  const q = res0.indicators?.quote?.[0];
  const closes = q?.close ?? [];
  const vols = q?.volume ?? [];
  const m = stock.multiplier || 1;
  const points: { t: number; v: number }[] = [];
  const volume: { t: number; v: number }[] = [];
  (res0.timestamp ?? []).forEach((t, i) => {
    const c = closes[i];
    if (c == null || !(c > 0)) return;
    points.push({ t, v: c * m });
    // Stocks report shares traded (x price = USD); Yahoo's crypto pairs already report volume in USD.
    volume.push({ t, v: stock.kind === 'crypto' ? vols[i] ?? 0 : (vols[i] ?? 0) * c });
  });
  return { ...empty, points, volume, volume24h: sumLast24h(volume), venue: stock.kind === 'crypto' ? 'Yahoo Finance, 24/7' : 'Yahoo Finance, extended hours' };
}
