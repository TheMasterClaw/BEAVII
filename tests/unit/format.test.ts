/** Display helpers: price-age labels, the "no investors" NAV guard, and hiding our own test funds. */
import { describe, expect, test } from 'bun:test';
import { formatAge } from '@/lib/utils';
import { MIN_INVESTED_SHARES, hasInvestors, isTestFund } from '@/lib/etf-shared';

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

describe('isTestFund', () => {
  test('funds our own test runs create are hidden from public lists', () => {
    expect(isTestFund({ name: 'E2E test 2026-11-29T10:09', description: 'Automated end-to-end test fund (paused). Not for use.' })).toBe(true);
    expect(isTestFund({ name: 'Audit Test', description: 'F-05 test' })).toBe(true);
    expect(isTestFund({ name: 'Anything', description: 'Automated end-to-end test fund. Not for use.' })).toBe(true);
  });
  test('real funds stay visible, even with "test" in the name', () => {
    expect(isTestFund({ name: 'BEAVII Magnificent 7', description: 'Equal-weight basket of the seven largest US tech stocks.' })).toBe(false);
    expect(isTestFund({ name: 'Backtest Winners', description: '' })).toBe(false);
    expect(isTestFund({ name: 'My E2E test-free fund' })).toBe(false);
  });
});
