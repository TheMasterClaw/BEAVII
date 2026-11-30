/** Display helpers: price-age labels and the "no investors" NAV guard. */
import { describe, expect, test } from 'bun:test';
import { formatAge } from '@/lib/utils';
import { MIN_INVESTED_SHARES, hasInvestors } from '@/lib/etf';

describe('formatAge', () => {
  test.each([
    [0, '0 s'],
    [59.4, '59 s'],
    [60, '1 min'],
    [3599, '59 min'],
    [3600, '1 h'],
    [3600 + 5 * 60, '1 h 5 min'],
    [86_400, '1 d'],
    [156_031, '1 d 19 h'], // the flagship's stalest price when this was written ("2601 min" before)
    [-5, '0 s'],
  ])('%p s -> %p', (sec, label) => {
    expect(formatAge(sec)).toBe(label);
  });
});

describe('hasInvestors', () => {
  test('only the 1e-9 dead shares left -> no investors (NAV/share would read $29M on $0.03)', () => {
    expect(hasInvestors(1e-9)).toBe(false);
    expect(hasInvestors(0)).toBe(false);
  });
  test('any real holding counts', () => {
    expect(hasInvestors(MIN_INVESTED_SHARES)).toBe(true);
    expect(hasInvestors(510.04)).toBe(true);
  });
});
