/** Second-source price check used by the oracle sync. Pure, no network. */
import { describe, expect, test } from 'bun:test';
import { MAX_REFERENCE_AGE_MS, crossCheckPrices, type Reference } from '@/lib/price-crosscheck';

const NOW = Date.parse('2026-11-30T21:15:00Z');
const fresh = new Date(NOW - 3600_000).toISOString();
const ref = (entries: [string, number, string?][]) => new Map<string, Reference>(entries.map(([s, price, updatedAt = fresh]) => [s, { price, updatedAt }]));

describe('crossCheckPrices', () => {
  test('market price within 15% of the reference is accepted and counted as verified', () => {
    const r = crossCheckPrices([{ symbol: 'AAPLc', price: 114, source: 'market' }], ref([['AAPLc', 100]]), NOW);
    expect(r.accepted.map((x) => x.symbol)).toEqual(['AAPLc']);
    expect(r).toMatchObject({ verified: 1, unverified: 0, diverged: [] });
  });

  test('market price more than 15% away is held back, in either direction', () => {
    const r = crossCheckPrices(
      [
        { symbol: 'UP', price: 116, source: 'market' },
        { symbol: 'DOWN', price: 84, source: 'market' },
      ],
      ref([['UP', 100], ['DOWN', 100]]),
      NOW,
    );
    expect(r.accepted).toEqual([]);
    expect(r.diverged).toEqual([
      { symbol: 'UP', price: 116, reference: 100 },
      { symbol: 'DOWN', price: 84, reference: 100 },
    ]);
  });

  test('NAV and crypto rows are never checked, even against a wildly different reference', () => {
    const rows = [
      { symbol: 'TSLAc', price: 400, source: 'nav' },
      { symbol: 'tBTC', price: 90_000, source: 'cmc' },
    ];
    const r = crossCheckPrices(rows, ref([['TSLAc', 1], ['tBTC', 1]]), NOW);
    expect(r.accepted).toEqual(rows);
    expect(r).toMatchObject({ verified: 0, unverified: 0, diverged: [] });
  });

  test('no reference, a zero price, or a stale quote lets the row through as unverified', () => {
    const stale = new Date(NOW - MAX_REFERENCE_AGE_MS - 1).toISOString();
    const r = crossCheckPrices(
      [
        { symbol: 'NOREF', price: 50, source: 'market' },
        { symbol: 'ZERO', price: 50, source: 'market' },
        { symbol: 'STALE', price: 50, source: 'market' },
      ],
      ref([['ZERO', 0], ['STALE', 1, stale]]),
      NOW,
    );
    expect(r.accepted.map((x) => x.symbol)).toEqual(['NOREF', 'ZERO', 'STALE']);
    expect(r).toMatchObject({ verified: 0, unverified: 3, diverged: [] });
  });

  test('an unparseable reference timestamp is treated as unverified, not as fresh', () => {
    const r = crossCheckPrices([{ symbol: 'X', price: 50, source: 'market' }], ref([['X', 1, 'not a date']]), NOW);
    expect(r).toMatchObject({ unverified: 1, diverged: [] });
  });
});
