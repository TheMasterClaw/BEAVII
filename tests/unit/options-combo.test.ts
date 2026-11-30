/** Multi-leg and roll planning against a synthetic order book (src/lib/options-combo.ts). */
import { describe, expect, test } from 'bun:test';
import { planCombo, planRoll, spreadExtra, type BookOrder } from '@/lib/options-combo';
import { optionSeriesId, toStrike8, type Leg } from '@/lib/options-math';

const U = '0xB200000000000000000000D755ffba87BFDF82Ab';
const E = 1796418000; // a Friday 21:00 UTC
const ME = '0x0000000000000000000000000000000000000001';
const MM = '0x00000000000000000000000000000000000000aa';
const fees = { openFeePerShare: 0.01, minFee: 0.02, maxFee: 10 };
const sid = (k: number, isCall: boolean, e = E) => optionSeriesId(U, toStrike8(k), e, isCall).toString();
let n = 0;
const order = (k: number, isCall: boolean, isBuy: boolean, price: number, remaining = '5', maker = MM, e = E): BookOrder => ({
  orderId: String(++n),
  maker,
  isBuy,
  seriesId: sid(k, isCall, e),
  price,
  remaining,
});
const leg = (isCall: boolean, strike: number, side: 'long' | 'short', size = 1): Leg => ({ isCall, strike, side, size, premium: 0 });

describe('planCombo', () => {
  test('bull put spread: buys the 90 put first, writes the 95 put against it, locks only the $5 gap', () => {
    const orders = [order(90, false, false, 0.5), order(90, false, false, 0.45, '0.5'), order(95, false, true, 1.6), order(95, false, true, 1.7, '5', ME)];
    const p = planCombo([leg(false, 95, 'short'), leg(false, 90, 'long')], U, E, orders, fees, ME);
    expect(p.missing).toEqual([]);
    expect(p.legs.map((l) => l.leg.side)).toEqual(['long', 'short']); // hedge bought first
    expect(p.legs[0].order.price).toBe(0.5); // the 0.45 ask is too small
    expect(p.legs[1].order.price).toBe(1.6); // never fills your own 1.70 bid
    expect(p.legs[1].hedgeSeriesId).toBe(sid(90, false));
    expect(p.net).toBeCloseTo(1.6 - 0.5 - 0.04, 10);
    expect(p.cashNeeded).toBeCloseTo(0.5 + 0.02 + 5, 10);
    expect(p.stockNeeded).toBe(0);
  });

  test('iron condor pairs each short with the long on its own side', () => {
    const legs = [leg(false, 85, 'long'), leg(false, 95, 'short'), leg(true, 105, 'short'), leg(true, 115, 'long')];
    const orders = [order(85, false, false, 0.2), order(95, false, true, 1), order(105, true, true, 1), order(115, true, false, 0.2)];
    const p = planCombo(legs, U, E, orders, fees, ME);
    const short = (isCall: boolean) => p.legs.find((l) => l.leg.side === 'short' && l.leg.isCall === isCall)!;
    expect(short(false).hedgeSeriesId).toBe(sid(85, false));
    expect(short(true).hedgeSeriesId).toBe(sid(115, true));
    expect(p.cashNeeded).toBeCloseTo(0.2 + 0.02 + 0.2 + 0.02 + 10, 10); // put gap $10
    expect(p.stockNeeded).toBeCloseTo((115 - 105) / 105, 10); // call gap in shares
  });

  test('reports legs with no liquidity instead of planning a partial trade', () => {
    const p = planCombo([leg(true, 100, 'long'), leg(true, 110, 'short')], U, E, [order(100, true, false, 3)], fees, ME);
    expect(p.missing.length).toBe(1);
    expect(p.missing[0].leg.strike).toBe(110);
  });

  test('a covered call is fully collateralised with one share per call', () => {
    const p = planCombo([leg(true, 105, 'short', 0.3)], U, E, [order(105, true, true, 2)], fees, ME);
    expect(p.legs[0].hedgeSeriesId).toBeNull();
    expect(p.stockNeeded).toBeCloseTo(0.3, 12);
  });

  test('buying a series you are short is closing: no fee', () => {
    const p = planCombo([leg(true, 105, 'long')], U, E, [order(105, true, false, 2)], fees, ME, new Set([sid(105, true)]));
    expect(p.fees).toBe(0);
  });

  test('spreadExtra matches the contract rules', () => {
    expect(spreadExtra(leg(true, 100, 'short'), leg(true, 95, 'long'))).toBe(0);
    expect(spreadExtra(leg(true, 100, 'short'), leg(true, 110, 'long'))).toBeCloseTo(0.1, 12);
    expect(spreadExtra(leg(false, 100, 'short'), leg(false, 90, 'long'))).toBe(10);
    expect(spreadExtra(leg(false, 100, 'short'), leg(false, 105, 'long'))).toBe(0);
  });
});

describe('planRoll', () => {
  const E2 = E + 7 * 86400;
  test('long call: sell into the current bid, buy the next expiry ask', () => {
    const orders = [order(100, true, true, 2.5), order(100, true, false, 3.4, '5', MM, E2)];
    const r = planRoll({ seriesId: sid(100, true), long: 1, short: 0 }, { seriesId: sid(100, true, E2), isCall: true, strike: 100 }, orders, fees, ME);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.legs[1].writeFirst).toBe(false);
    expect(r.net).toBeCloseTo(2.5 - 3.4 - 0.02, 10);
  });

  test('short put: buy back the current ask, write into the next expiry bid', () => {
    const orders = [order(95, false, false, 0.4), order(95, false, true, 1.1, '5', MM, E2)];
    const r = planRoll({ seriesId: sid(95, false), long: 0, short: 2 }, { seriesId: sid(95, false, E2), isCall: false, strike: 95 }, orders, fees, ME);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.isShort).toBe(true);
    expect(r.legs[1].writeFirst).toBe(true);
    expect(r.net).toBeCloseTo(-0.8 + 2.2 - 0.02, 10);
    expect(r.cashNeeded).toBeCloseTo(0.8 + 0.02 + 190, 10);
  });

  test('no liquidity: says why', () => {
    const r = planRoll({ seriesId: sid(95, false), long: 1, short: 0 }, { seriesId: sid(95, false, E2), isCall: false, strike: 95 }, [], fees, ME);
    expect(r.ok).toBe(false);
  });
});
