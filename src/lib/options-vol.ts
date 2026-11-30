/**
 * Volatility analytics from daily closes (server-side): realised vol over 10/30/90 days and an IV rank /
 * percentile that compares the vol the pool prices at with the stock's own past year of 30-day realised vol.
 * There is no listed options market for the test tokens, so "IV rank" is measured against realised history.
 */
import type { TestStock } from '@/config/base-sepolia';
import { fetchUnderlyingHistory } from '@/lib/stock-history';

const TRADING_DAYS = 252;

/** Annualised close-to-close volatility of the last `window` daily returns. */
export function realizedVol(closes: number[], window: number): number | null {
  if (closes.length < window + 1) return null;
  const slice = closes.slice(-(window + 1));
  const rets = slice.slice(1).map((c, i) => Math.log(c / slice[i]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(rets.length - 1, 1);
  return Math.sqrt(variance * TRADING_DAYS);
}

/** Rolling 30-day realised vol for every day with enough history. */
export function rollingVol(closes: number[], window = 30): number[] {
  const out: number[] = [];
  for (let i = window + 1; i <= closes.length; i++) {
    const v = realizedVol(closes.slice(0, i), window);
    if (v != null) out.push(v);
  }
  return out;
}

/** IV rank: where `iv` sits in the year's vol range (0-100). IV percentile: share of days with lower vol (0-100). */
export function ivRank(iv: number, history: number[]) {
  if (!history.length) return { rank: null, percentile: null, low: null, high: null };
  const low = Math.min(...history);
  const high = Math.max(...history);
  const rank = high > low ? Math.min(Math.max(((iv - low) / (high - low)) * 100, 0), 100) : 50;
  const percentile = (history.filter((v) => v < iv).length / history.length) * 100;
  return { rank, percentile, low, high };
}

export interface VolStats {
  realized10: number | null;
  realized30: number | null;
  realized90: number | null;
  history: number[]; // rolling 30d realised vol, oldest first (about a year)
  closes: { t: number; v: number }[];
}

export async function volStats(stock: TestStock): Promise<VolStats> {
  const closes = await fetchUnderlyingHistory(stock, '1y');
  const v = closes.map((p) => p.v);
  return {
    realized10: realizedVol(v, 10),
    realized30: realizedVol(v, 30),
    realized90: realizedVol(v, 90),
    history: rollingVol(v, 30),
    closes,
  };
}
