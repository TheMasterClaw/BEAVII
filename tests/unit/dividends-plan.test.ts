/** Dividend agent planning: which underlying dividends get posted to the DividendOracle. */
import { describe, expect, test } from 'bun:test';

const { planDividendPosts, MIN_GAP_SEC, MAX_BACKDATE_SEC } = await import('@/lib/dividends-plan');

const DAY = 86_400;
const NOW = 1_800_000_000;
const tok = (symbol: string, o: Partial<{ multiplier: number; priceUsd: number; lastExDate: number }> = {}) => ({
  token: `0x${symbol}`, symbol, multiplier: 1, priceUsd: 200, lastExDate: 0, ...o,
});

describe('planDividendPosts', () => {
  test('posts the newest recent dividend, per token, scaled by the multiplier', () => {
    const plan = planDividendPosts(
      [tok('AAPLc', { multiplier: 1.02 })],
      { AAPL: [{ exDate: NOW - 40 * DAY, amount: 0.25 }, { exDate: NOW - 2 * DAY, amount: 0.26 }] },
      NOW,
    );
    expect(plan).toEqual([{ token: '0xAAPLc', symbol: 'AAPLc', exDate: NOW - 2 * DAY, amountPerToken: 0.26 * 1.02 }]);
  });

  test('maps Coinbase symbols to Yahoo tickers (BRK.Bc -> BRK-B)', () => {
    expect(planDividendPosts([tok('BRK.Bc')], { 'BRK-B': [{ exDate: NOW - DAY, amount: 1 }] }, NOW)).toHaveLength(1);
  });

  test('skips future, too-old, too-soon and oversized dividends (mirrors the oracle)', () => {
    const d = (exDate: number, amount = 1) => ({ AAPL: [{ exDate, amount }] });
    expect(planDividendPosts([tok('AAPLc')], d(NOW + DAY), NOW)).toEqual([]);
    expect(planDividendPosts([tok('AAPLc')], d(NOW - MAX_BACKDATE_SEC - 1), NOW)).toEqual([]);
    const last = NOW - 10 * DAY;
    expect(planDividendPosts([tok('AAPLc', { lastExDate: last })], d(last + MIN_GAP_SEC - 1 > NOW ? NOW : NOW - DAY), NOW)).toEqual([]);
    expect(planDividendPosts([tok('AAPLc', { priceUsd: 10 })], d(NOW - DAY, 0.51), NOW)).toEqual([]);
    expect(planDividendPosts([tok('AAPLc', { priceUsd: 10 })], d(NOW - DAY, 0.5), NOW)).toHaveLength(1);
    expect(planDividendPosts([tok('AAPLc', { priceUsd: 0 })], d(NOW - DAY), NOW)).toEqual([]);
  });

  test('an already-posted dividend is not posted again', () => {
    const ex = NOW - 3 * DAY;
    expect(planDividendPosts([tok('AAPLc', { lastExDate: ex })], { AAPL: [{ exDate: ex, amount: 0.26 }] }, NOW)).toEqual([]);
  });

  test('tokens with no dividend data are ignored', () => {
    expect(planDividendPosts([tok('TSLAc')], {}, NOW)).toEqual([]);
  });
});
