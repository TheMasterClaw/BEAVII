/**
 * Red-team fixes: client IPs only come from forwarding headers behind a trusted proxy, and imported tokens are priced
 * at the liquidity-weighted median of their pools, so one thin pool can't set the price.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { clientIp } from '@/lib/client-ip';
import { weightedMedian } from '@/lib/dex-price';

const env = { VERCEL: process.env.VERCEL, TRUST_PROXY_HEADERS: process.env.TRUST_PROXY_HEADERS };
afterEach(() => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const spoofed = new Headers({ 'x-forwarded-for': '6.6.6.6, 10.0.0.1', 'x-real-ip': '1.2.3.4' });

describe('clientIp', () => {
  test('ignores forwarding headers when no trusted proxy sets them', () => {
    delete process.env.VERCEL;
    delete process.env.TRUST_PROXY_HEADERS;
    expect(clientIp(spoofed)).toBe('untrusted-proxy');
  });

  test('on Vercel, prefers x-real-ip, then the first x-forwarded-for hop', () => {
    process.env.VERCEL = '1';
    expect(clientIp(spoofed)).toBe('1.2.3.4');
    expect(clientIp(new Headers({ 'x-forwarded-for': '6.6.6.6, 10.0.0.1' }))).toBe('6.6.6.6');
  });

  test('self-hosted behind a proxy opts in with TRUST_PROXY_HEADERS', () => {
    delete process.env.VERCEL;
    process.env.TRUST_PROXY_HEADERS = 'true';
    expect(clientIp(spoofed)).toBe('1.2.3.4');
  });
});

describe('weightedMedian', () => {
  test('a thin pool far off the market does not move the price', () => {
    expect(weightedMedian([{ price: 1, liq: 900_000 }, { price: 50, liq: 60_000 }])).toBe(1);
  });

  test('single pool and empty input', () => {
    expect(weightedMedian([{ price: 2.5, liq: 10 }])).toBe(2.5);
    expect(weightedMedian([])).toBe(0);
  });

  test('picks the price where cumulative liquidity crosses half', () => {
    expect(weightedMedian([{ price: 3, liq: 30 }, { price: 1, liq: 10 }, { price: 2, liq: 20 }])).toBe(2);
  });
});
