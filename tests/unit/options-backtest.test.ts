/** Backtester and volatility analytics (src/lib/options-backtest.ts, src/lib/options-vol.ts) on synthetic prices. */
import { describe, expect, test } from 'bun:test';
import { backtest } from '@/lib/options-backtest';
import { ivRank, realizedVol, rollingVol } from '@/lib/options-vol';

/** Daily closes (weekdays only) from a deterministic random walk with the given annual vol and drift per day. */
function series(days: number, vol: number, drift = 0, start = 100) {
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const out: { t: number; v: number }[] = [];
  let v = start;
  let t = Date.UTC(2025, 0, 6) / 1000; // a Monday
  while (out.length < days) {
    const wd = new Date(t * 1000).getUTCDay();
    if (wd !== 0 && wd !== 6) {
      const z = Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
      v *= Math.exp(drift + (vol / Math.sqrt(252)) * z);
      out.push({ t: t + 21 * 3600, v });
    }
    t += 86400;
  }
  return out;
}

describe('volatility', () => {
  test('realised vol recovers the generating vol', () => {
    const s = series(400, 0.4).map((p) => p.v);
    expect(realizedVol(s, 250)!).toBeGreaterThan(0.33);
    expect(realizedVol(s, 250)!).toBeLessThan(0.47);
    expect(realizedVol([1, 2], 30)).toBeNull();
    expect(rollingVol(s, 30).length).toBe(s.length - 30);
  });

  test('IV rank and percentile', () => {
    const r = ivRank(0.4, [0.2, 0.3, 0.4, 0.5, 0.6]);
    expect(r.rank).toBeCloseTo(50, 8);
    expect(r.percentile).toBeCloseTo(40, 8);
    expect(ivRank(0.9, [0.2, 0.6]).rank).toBe(100);
    expect(ivRank(0.4, []).rank).toBeNull();
  });
});

describe('backtest', () => {
  test('weekly long calls on a strongly rising stock make money; puts lose', () => {
    const up = series(260, 0.3, 0.004);
    const calls = backtest(up, 'long-call', { weeks: 1 });
    const puts = backtest(up, 'long-put', { weeks: 1 });
    expect(calls.trades.length).toBeGreaterThan(40);
    expect(calls.totalPnl).toBeGreaterThan(0);
    expect(puts.totalPnl).toBeLessThan(0);
    for (const t of calls.trades) {
      expect(new Date(t.entryTime * 1000).getUTCDay()).toBe(5);
      expect(t.exitTime - t.entryTime).toBeGreaterThan(5 * 86400);
      expect(t.fees).toBeGreaterThan(0);
    }
  });

  test('stats are consistent: equity ends at total P&L, win rate in [0,1], drawdown >= 0', () => {
    const r = backtest(series(300, 0.5), 'iron-condor', { weeks: 2, size: 0.5 });
    expect(r.trades.length).toBeGreaterThan(10);
    expect(r.equity[r.equity.length - 1].v).toBeCloseTo(r.totalPnl, 8);
    expect(r.winRate).toBeGreaterThanOrEqual(0);
    expect(r.winRate).toBeLessThanOrEqual(1);
    expect(r.maxDrawdown).toBeGreaterThanOrEqual(0);
    expect(r.avgCapital).toBeGreaterThan(0);
    expect(r.trades.every((t) => t.legs.length === 4)).toBe(true);
  });

  test('short history gives no trades instead of throwing', () => {
    expect(backtest(series(20, 0.3), 'long-call').trades.length).toBe(0);
  });
});
