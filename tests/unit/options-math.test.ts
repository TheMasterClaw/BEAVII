/**
 * Black-Scholes and listing rules shared by the options UI and API (src/lib/options-math.ts), which mirror
 * contracts/OptionMath.sol and StockOptions.sol. Reference values from the closed-form model.
 */
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_OPTION_PARAMS,
  bsCall,
  exerciseFee,
  tradeFee,
  greeks,
  expectedMove,
  probAbove,
  strategyStats,
  buildStrategy,
  STRATEGIES,
  type Leg,
  type StrategyKey,
  bsPut,
  cappedValue,
  isListedExpiry,
  listedExpiries,
  ncdf,
  optionSeriesId,
  payoutPerShare,
  quoteOption,
  strikeLadder,
  strikeStep,
  toStrike8,
} from '@/lib/options-math';

describe('normal CDF (A&S 26.2.17)', () => {
  test('matches known values within the 7.5e-8 A&S bound', () => {
    expect(ncdf(0)).toBeCloseTo(0.5, 6);
    expect(ncdf(1)).toBeCloseTo(0.8413447461, 6);
    expect(ncdf(-1.96)).toBeCloseTo(0.0249978952, 6);
    expect(ncdf(3)).toBeCloseTo(0.9986501020, 6);
    expect(ncdf(50)).toBe(1);
    expect(ncdf(-50)).toBe(0);
  });
});

describe('Black-Scholes', () => {
  test('textbook case S=100 K=100 vol=20% T=1 r=5%', () => {
    expect(bsCall(100, 100, 0.2, 1, 0.05)).toBeCloseTo(10.4506, 3);
    expect(bsPut(100, 100, 0.2, 1, 0.05)).toBeCloseTo(5.5735, 3);
  });

  test('put-call parity holds', () => {
    const [S, K, v, t, r] = [374.35, 380, 0.6, 14 / 365, 0.04];
    expect(bsCall(S, K, v, t, r) - bsPut(S, K, v, t, r)).toBeCloseTo(S - K * Math.exp(-r * t), 8);
  });

  test('expired or zero-vol options are worth intrinsic', () => {
    expect(bsCall(110, 100, 0.3, 0, 0.04)).toBe(10);
    expect(bsPut(90, 100, 0, 0.5, 0.04)).toBe(10);
    expect(bsCall(90, 100, 0.3, 0, 0.04)).toBe(0);
  });
});

describe('capped payout', () => {
  test('calls pay at most the strike, puts at most the strike', () => {
    expect(payoutPerShare(true, 150, 100)).toBe(50);
    expect(payoutPerShare(true, 260, 100)).toBe(100);
    expect(payoutPerShare(true, 90, 100)).toBe(0);
    expect(payoutPerShare(false, 0, 100)).toBe(100);
    expect(payoutPerShare(false, 120, 100)).toBe(0);
  });

  test('capped call is the K/2K spread and barely differs from a vanilla call near the money', () => {
    const v = cappedValue(true, 100, 100, 0.5, 30 / 365, 0.04);
    expect(v).toBeCloseTo(bsCall(100, 100, 0.5, 30 / 365, 0.04) - bsCall(100, 200, 0.5, 30 / 365, 0.04), 10);
    expect(bsCall(100, 100, 0.5, 30 / 365, 0.04) - v).toBeLessThan(1e-4);
    expect(cappedValue(true, 1000, 100, 0.5, 0, 0.04)).toBe(100);
  });
});

describe('quoteOption', () => {
  test('ask = fair * (1 + spread), bid = fair * (1 - spread), collateral = strike', () => {
    const q = quoteOption(true, 374.35, 375, 0.6, 7 * 86400);
    expect(q.ask).toBeCloseTo(q.fair * 1.03, 10);
    expect(q.bid).toBeCloseTo(q.fair * 0.97, 10);
    expect(q.collateral).toBe(375);
    expect(q.delta).toBeGreaterThan(0.4);
    expect(q.delta).toBeLessThan(0.6);
  });

  test('deep out of the money asks hit the minimum premium floor', () => {
    const q = quoteOption(false, 100, 60, 0.2, 7 * 86400);
    expect(q.fair).toBeLessThan(1e-6);
    expect(q.ask).toBeCloseTo(60 * 0.0005, 10);
  });

  test('put delta is negative', () => {
    expect(quoteOption(false, 100, 100, 0.3, 30 * 86400).delta).toBeLessThan(0);
  });
});

describe('listing rules', () => {
  test('expiries are Fridays 21:00 UTC, past the cutoff and within maxExpiry', () => {
    const now = Date.UTC(2026, 10, 30, 12) / 1000; // Mon 30 Nov 2026
    const out = listedExpiries(now);
    expect(out.length).toBeGreaterThanOrEqual(4);
    for (const e of out) {
      const d = new Date(e * 1000);
      expect(d.getUTCDay()).toBe(5);
      expect(d.getUTCHours()).toBe(21);
      expect(isListedExpiry(e)).toBe(true);
      expect(e - now).toBeGreaterThan(DEFAULT_OPTION_PARAMS.tradingCutoff);
      expect(e - now).toBeLessThanOrEqual(DEFAULT_OPTION_PARAMS.maxExpiry);
    }
    expect(new Date(out[0] * 1000).toISOString()).toBe('2026-12-04T21:00:00.000Z');
  });

  test('a Thursday after 21:00 skips the next day (inside the 24h cutoff)', () => {
    const thu = Date.UTC(2026, 11, 3, 22) / 1000;
    expect(new Date(listedExpiries(thu)[0] * 1000).toISOString()).toBe('2026-12-11T21:00:00.000Z');
  });

  test('strike ladder sits on the contract grid and inside the moneyness band', () => {
    for (const spot of [7.3, 46.63, 98.4, 147.98, 374.35, 587.44, 1420]) {
      const ks = strikeLadder(spot);
      expect(ks.length).toBeGreaterThan(5);
      for (const k of ks) {
        expect(Math.abs(k / strikeStep(k) - Math.round(k / strikeStep(k)))).toBeLessThan(1e-9);
        expect(k).toBeGreaterThanOrEqual(spot * 0.5);
        expect(k).toBeLessThanOrEqual(spot * 1.5);
        expect(Number(toStrike8(k) % toStrike8(strikeStep(k)))).toBe(0);
      }
    }
  });

  test('series id is deterministic and distinguishes calls from puts', () => {
    const u = '0xB200000000000000000000D755ffba87BFDF82Ab';
    const a = optionSeriesId(u, toStrike8(375), 1796418000, true);
    expect(optionSeriesId(u, toStrike8(375), 1796418000, true)).toBe(a);
    expect(optionSeriesId(u, toStrike8(375), 1796418000, false)).not.toBe(a);
  });
});

describe('platform fees', () => {
  test('trade fee: 0.03% of notional, capped at 12.5% of premium, $0.02 floor', () => {
    expect(tradeFee(374.35 * 10, 150)).toBeCloseTo(1.12305, 8); // notional fee wins
    expect(tradeFee(374.35 * 10, 4)).toBeCloseTo(0.5, 8); // cheap option: capped at 12.5% of premium
    expect(tradeFee(18.7, 0.6)).toBe(0.02); // tiny fractional trade: the floor pays for the gas
  });

  test('a sale never costs more than it pays', () => {
    expect(tradeFee(10, 0.01, undefined, 'sell')).toBe(0.01);
  });

  test('exercise fee is zero on worthless options and capped at 12.5% of payout', () => {
    expect(exerciseFee(4000, 0)).toBe(0);
    expect(exerciseFee(4000, 25)).toBeCloseTo(0.8, 8);
    expect(exerciseFee(4000, 2)).toBeCloseTo(0.25, 8);
  });
});

describe('analytics', () => {
  test('Greeks: ATM call delta ~0.5+, put delta = call delta - 1, theta negative, gamma/vega positive', () => {
    const c = greeks(true, 100, 100, 0.3, 30 / 365, 0.04);
    const p = greeks(false, 100, 100, 0.3, 30 / 365, 0.04);
    expect(c.delta).toBeGreaterThan(0.5);
    expect(c.delta).toBeLessThan(0.56);
    expect(p.delta).toBeCloseTo(c.delta - 1, 10);
    expect(c.gamma).toBeCloseTo(p.gamma, 12);
    expect(c.theta).toBeLessThan(0);
    expect(c.vega).toBeGreaterThan(0);
    // vega check by finite difference
    const bump = bsCall(100, 100, 0.31, 30 / 365, 0.04) - bsCall(100, 100, 0.3, 30 / 365, 0.04);
    expect(c.vega).toBeCloseTo(bump, 3);
  });

  test('expected move is one standard deviation', () => {
    expect(expectedMove(100, 0.5, 1)).toBeCloseTo(50, 10);
    expect(expectedMove(374, 0.6, 7 / 365)).toBeCloseTo(374 * 0.6 * Math.sqrt(7 / 365), 10);
  });

  test('long call: POP = P(S_T > breakeven), defined risk, unbounded profit when uncapped', () => {
    const legs: Leg[] = [{ isCall: true, strike: 100, side: 'long', size: 1, premium: 3 }];
    const st = strategyStats(legs, 100, 0.3, 30 / 365, 0.04);
    expect(st.maxProfit).toBe(Infinity);
    expect(st.maxLoss).toBeCloseTo(3, 6);
    expect(st.breakevens.length).toBe(1);
    expect(st.breakevens[0]).toBeCloseTo(103, 1);
    expect(st.pop).toBeCloseTo(probAbove(100, 103, 0.3, 30 / 365, 0.04), 2);
  });

  test('capped pool call has bounded profit; short uncapped call has unbounded loss', () => {
    const capped = strategyStats([{ isCall: true, strike: 100, side: 'long', size: 1, premium: 3, capped: true }], 100, 0.8, 0.5, 0);
    expect(capped.maxProfit).toBeCloseTo(97, 6);
    const short = strategyStats([{ isCall: true, strike: 100, side: 'short', size: 1, premium: 3 }], 100, 0.3, 0.1, 0);
    expect(short.maxLoss).toBe(Infinity);
    expect(short.maxProfit).toBeCloseTo(3, 6);
  });

  test('iron condor: defined risk on both sides, two breakevens, POP between 0 and 1', () => {
    const ladder = strikeLadder(100);
    const legs = buildStrategy('iron-condor', ladder, 100, 1, (isCall, k, side) => quoteOption(isCall, 100, k, 0.3, 30 * 86400)[side === 'long' ? 'ask' : 'bid']);
    expect(legs.length).toBe(4);
    const st = strategyStats(legs, 100, 0.3, 30 / 365, 0.04);
    expect(Number.isFinite(st.maxProfit)).toBe(true);
    expect(Number.isFinite(st.maxLoss)).toBe(true);
    expect(st.maxProfit).toBeGreaterThan(0);
    expect(st.breakevens.length).toBe(2);
    expect(st.pop).toBeGreaterThan(0.2);
    expect(st.pop).toBeLessThan(0.95);
  });

  test('every preset builds legs on the ladder', () => {
    const ladder = strikeLadder(374.35);
    for (const key of Object.keys(STRATEGIES) as StrategyKey[]) {
      const legs = buildStrategy(key, ladder, 374.35, 0.1, () => 1);
      expect(legs.length).toBeGreaterThan(0);
      for (const l of legs) expect(ladder).toContain(l.strike);
    }
  });
});
