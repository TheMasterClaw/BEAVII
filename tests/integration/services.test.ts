/** Live third-party services the app depends on: Coinbase Tokenized Stocks API, Yahoo Finance, Supabase. */
import { describe, expect, test } from 'bun:test';

const core = await import('@/lib/stock-prices-core.mjs');
const { STOCKS } = await import('@/config/base-sepolia');

describe('Coinbase Tokenized Stocks API', () => {
  let records: any[] = [];

  test('returns the full catalog with the fields the app reads', async () => {
    records = await core.fetchTokenRecords();
    expect(records.length).toBeGreaterThanOrEqual(STOCKS.length);
    for (const r of records) {
      expect(typeof r.symbol).toBe('string');
      expect(r.contract_address).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(Number.isInteger(r.decimals)).toBe(true);
    }
  });

  test('every test stock still exists on mainnet at the same address', () => {
    const live = new Map(records.map((r) => [r.symbol, r.contract_address.toLowerCase()]));
    const gone = STOCKS.filter((s) => live.get(s.symbol) !== s.mainnetAddress.toLowerCase()).map((s) => s.symbol);
    expect(gone).toEqual([]);
  });

  test('new mainnet listings not mirrored yet (informational)', () => {
    const known = new Set(STOCKS.map((s) => s.symbol));
    const fresh = records.filter((r) => !known.has(r.symbol)).map((r) => r.symbol);
    if (fresh.length) console.warn(`  ${fresh.length} new Coinbase listings: run scripts/create-stock-tokens.mjs (${fresh.slice(0, 10).join(', ')})`);
    expect(Array.isArray(fresh)).toBe(true);
  });
});

describe('Yahoo Finance spark', () => {
  test('returns USD prices for well-known tickers', async () => {
    const p = await core.fetchMarketPrices(['AAPL', 'MSFT', 'BRK-B']);
    for (const t of ['AAPL', 'MSFT', 'BRK-B']) {
      expect(p[t]?.price).toBeGreaterThan(1);
      expect(p[t]?.time).toBeGreaterThan(1_700_000_000);
    }
  });

  test('fetchAllStockPrices prices at least 97% of the catalog, NAV wins where published', async () => {
    const { prices, records } = await core.fetchAllStockPrices();
    const missing = STOCKS.filter((s) => !(prices[s.symbol]?.price > 0)).map((s) => s.symbol);
    expect(missing.length / STOCKS.length).toBeLessThan(0.03);
    if (missing.length) console.warn(`  unpriced: ${missing.join(', ')}`);
    const withNav = records.filter((r: any) => r.nav_price > 0);
    expect(withNav.length).toBeGreaterThan(0);
    for (const r of withNav) expect(prices[r.symbol]).toMatchObject({ source: 'nav', price: Number(r.nav_price) });
  });
});

describe('Supabase (production project)', () => {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const head = (table: string, select: string) =>
    fetch(`${url}/rest/v1/${table}?select=${select}&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });

  test('is configured', () => {
    expect(url).toStartWith('https://');
    expect(key.length).toBeGreaterThan(20);
  });

  // One test per migration in supabase/migrations: each table must exist with the columns the code reads.
  for (const [table, cols, migration] of [
    ['agent_accounts', 'id,owner,key_hash,data,created_at', '20261125000000_agent_accounts.sql'],
    ['agent_once', 'value,expires_at', '20261125000000_agent_accounts.sql'],
    ['x_links', '*', '20261125010000_x_links.sql'],
    ['etf_nav_history', 'etf,t,nav,aum,supply', '20261126000000_etf_nav_history.sql'],
  ] as const) {
    test(`table ${table} exists (migration ${migration})`, async () => {
      const res = await head(table, cols);
      const body = res.ok ? '' : await res.text();
      expect({ table, status: res.status, body }).toEqual({ table, status: 200, body: '' });
    });
  }

  test('anon key cannot read the agent registry (RLS)', async () => {
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
    expect(anon).toBeTruthy();
    const res = await fetch(`${url}/rest/v1/agent_accounts?select=data&limit=5`, { headers: { apikey: anon!, Authorization: `Bearer ${anon}` } });
    const rows = res.ok ? ((await res.json()) as unknown[]) : [];
    expect(rows.length).toBe(0);
  });
});
