/** Manager console math: weight presets, rebalance plan, and cumulative fee earnings. */
import { describe, expect, test } from 'bun:test';

const { toBps, presetWeights, planRebalance, cumulativeEarnings } = await import('@/components/etf/manager-tools');

const h = (token: string, valueUsd: number, priceUsd: number | null, targetWeightBps = 0) => ({
  token, symbol: token.toUpperCase(), name: token, targetWeightBps, actualWeightBps: 0, balance: '0', priceUsd, priceAgeSec: 0, valueUsd,
});

describe('toBps', () => {
  test('always sums to exactly 10,000 (largest remainder)', () => {
    for (const raw of [[1, 1, 1], [1, 1, 1, 1, 1, 1, 1], [0.1, 0.2, 0.7], [3, 0, 5], [123.45, 6.7, 890.1]]) {
      expect(toBps(raw).reduce((a, x) => a + x, 0)).toBe(10_000);
    }
    expect(toBps([1, 1, 1])).toEqual([3334, 3333, 3333]);
    expect(toBps([0, 0])).toEqual([0, 0]);
  });
});

describe('presetWeights', () => {
  const holdings = [h('a', 300, 10), h('b', 100, 30), h('c', 600, 60)];
  test('equal, price-weighted, and current mix', () => {
    expect(presetWeights('equal', holdings)).toEqual({ a: '33.34', b: '33.33', c: '33.33' });
    expect(presetWeights('price', holdings)).toEqual({ a: '10.00', b: '30.00', c: '60.00' });
    expect(presetWeights('current', holdings)).toEqual({ a: '30.00', b: '10.00', c: '60.00' });
  });
  test('unavailable without prices or holdings', () => {
    expect(presetWeights('price', [h('a', 1, null)])).toBeNull();
    expect(presetWeights('current', [h('a', 0, 1)])).toBeNull();
    expect(presetWeights('equal', [])).toBeNull();
  });
});

describe('planRebalance', () => {
  test('moves each holding to total × target, buys and sells net to zero', () => {
    const plan = planRebalance([h('a', 300, 10), h('b', 700, 70)], { a: 5000, b: 5000 });
    expect(plan.totalUsd).toBe(1000);
    const byToken = Object.fromEntries(plan.rows.map((r) => [r.token, r]));
    expect(byToken.a.tradeUsd).toBeCloseTo(200, 9);
    expect(byToken.a.units).toBeCloseTo(20, 9);
    expect(byToken.b.tradeUsd).toBeCloseTo(-200, 9);
    expect(plan.turnoverUsd).toBeCloseTo(200, 9);
    expect(plan.rows.reduce((x, r) => x + r.tradeUsd, 0)).toBeCloseTo(0, 9);
  });
  test('a 0% target sells the holding out', () => {
    const plan = planRebalance([h('a', 500, 1), h('b', 500, 1)], { a: 10_000, b: 0 });
    expect(plan.rows.find((r) => r.token === 'b')!.tradeUsd).toBeCloseTo(-500, 9);
  });
});

describe('cumulativeEarnings', () => {
  test('sums the manager share in chain order and splits by fee type', () => {
    const ev = (block: number, usd: number, detail: string) => ({ id: String(block), etf: '0x1', block, logIndex: 0, t: block, tx: '0x', kind: 'fee' as const, actor: null, usd, shares: 0, detail });
    const r = cumulativeEarnings([ev(3, 1, 'exit'), ev(1, 2, 'entry'), ev(2, 0.5, 'management')]);
    expect(r.points.map((p) => p.v)).toEqual([2, 2.5, 3.5]);
    expect(r.by).toEqual({ management: 0.5, entry: 2, exit: 1 });
    expect(r.total).toBe(3.5);
  });
});
