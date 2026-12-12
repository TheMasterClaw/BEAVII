/** 24/7 stock pricing: which source is live when. Pure, no network. */
import { describe, expect, test } from 'bun:test';
import { MIN_STOCK_DEX_LIQUIDITY_USD, isUsRegularSession, pickStockPrice } from '@/lib/market-session';
import { crossCheckPrices, type Reference } from '@/lib/price-crosscheck';

// 2026-12-10 is a Thursday; New York is UTC-5 in December.
const OPEN = Date.parse('2026-12-10T15:00:00Z'); // 10:00 ET
const NIGHT = Date.parse('2026-12-11T06:40:00Z'); // 01:40 ET
const SATURDAY = Date.parse('2026-12-12T17:00:00Z');
const deep = { priceUsd: 124, liquidityUsd: MIN_STOCK_DEX_LIQUIDITY_USD * 2 };
const market = (now: number, ageMs = 60_000) => ({ price: 125, source: 'market' as const, updatedAt: new Date(now - ageMs).toISOString() });

describe('isUsRegularSession', () => {
  test('09:30-16:00 New York on weekdays only', () => {
    expect(isUsRegularSession(OPEN)).toBe(true);
    expect(isUsRegularSession(Date.parse('2026-12-10T14:29:00Z'))).toBe(false); // 09:29
    expect(isUsRegularSession(Date.parse('2026-12-10T14:30:00Z'))).toBe(true); // 09:30
    expect(isUsRegularSession(Date.parse('2026-12-10T21:00:00Z'))).toBe(false); // 16:00
    expect(isUsRegularSession(NIGHT)).toBe(false);
    expect(isUsRegularSession(SATURDAY)).toBe(false);
  });

  test('follows daylight saving (EDT in July)', () => {
    expect(isUsRegularSession(Date.parse('2026-07-15T13:45:00Z'))).toBe(true); // 09:45 EDT
    expect(isUsRegularSession(Date.parse('2026-07-15T20:05:00Z'))).toBe(false); // 16:05 EDT
  });
});

describe('pickStockPrice', () => {
  test('regular session with a fresh quote keeps the underlying price', () => {
    expect(pickStockPrice(market(OPEN), deep, OPEN)).toMatchObject({ price: 125, source: 'market' });
  });

  test('regular session keeps NAV', () => {
    expect(pickStockPrice({ price: 130, source: 'nav', updatedAt: null }, deep, OPEN)).toMatchObject({ price: 130, source: 'nav' });
  });

  test('nights and weekends use the 24/7 Base price', () => {
    expect(pickStockPrice(market(NIGHT, 6 * 3600_000), deep, NIGHT)).toMatchObject({ price: 124, source: 'onchain' });
    expect(pickStockPrice({ price: 130, source: 'nav', updatedAt: null }, deep, SATURDAY)).toMatchObject({ price: 124, source: 'onchain' });
  });

  test('a stale quote during session hours (holiday, halt) uses the Base price', () => {
    expect(pickStockPrice(market(OPEN, 3 * 3600_000), deep, OPEN)).toMatchObject({ source: 'onchain' });
  });

  test('shallow pools never set the price: falls back to the underlying', () => {
    const thin = { priceUsd: 1, liquidityUsd: MIN_STOCK_DEX_LIQUIDITY_USD - 1 };
    expect(pickStockPrice(market(NIGHT, 6 * 3600_000), thin, NIGHT)).toMatchObject({ price: 125, source: 'market' });
    expect(pickStockPrice(null, thin, NIGHT)).toBeNull();
  });

  test('no usable source gives null', () => {
    expect(pickStockPrice(null, null, NIGHT)).toBeNull();
    expect(pickStockPrice({ price: 0, source: 'market', updatedAt: null }, { priceUsd: NaN, liquidityUsd: 1e9 }, NIGHT)).toBeNull();
  });
});

describe('crossCheckPrices on onchain rows', () => {
  test('Base DEX prices are cross-checked against CoinMarketCap like market prices', () => {
    const ref = new Map<string, Reference>([['NVDAc', { price: 100, updatedAt: new Date(NIGHT - 60_000).toISOString() }]]);
    const ok = crossCheckPrices([{ symbol: 'NVDAc', price: 105, source: 'onchain' }], ref, NIGHT);
    expect(ok).toMatchObject({ verified: 1, diverged: [] });
    const bad = crossCheckPrices([{ symbol: 'NVDAc', price: 150, source: 'onchain' }], ref, NIGHT);
    expect(bad.accepted).toEqual([]);
    expect(bad.diverged).toHaveLength(1);
  });
});
