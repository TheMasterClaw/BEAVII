/**
 * Daily price history for a test stock's real-world underlying (Yahoo Finance chart API, keyless), scaled by the
 * token multiplier so it is in USD per token like every other price in the app. Server-side, cached per instance.
 * Market data only, for context: the onchain exchange price is what ITFs actually trade at.
 */
import { underlyingTicker } from '@/lib/stock-prices-core.mjs';
import type { TestStock } from '@/config/base-sepolia';

export const HISTORY_RANGES = { '1mo': 31, '3mo': 92, '1y': 366 } as const;
export type HistoryRange = keyof typeof HISTORY_RANGES;

const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; points: { t: number; v: number }[] }>();

/** Crypto test tokens (when the deployment has them) track SYMBOL-USD; stocks track the underlying share. */
export const yahooTicker = (s: { symbol: string; kind?: string }) => (s.kind === 'crypto' ? `${s.symbol}-USD` : underlyingTicker(s.symbol));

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
