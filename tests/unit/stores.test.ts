/** The local file stores (agent registry, NAV history) on a real temp filesystem. No env is loaded by default (see tests/setup.ts). */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-unit-stores-'));
process.chdir(tmp);

const { agentStore, agentStoreBackend, publicRecord } = await import('@/lib/agent-accounts/store');
const { navHistory, toBucket } = await import('@/lib/nav-history/store');

const rec = (id: string, owner: string, createdAt: number) => ({
  id,
  owner,
  name: `agent ${id}`,
  address: '0x0000000000000000000000000000000000000abc',
  keyHash: `hash-${id}`,
  keyPrefix: 'bva_x',
  limits: { maxTradeUsd: 10 },
  createdAt,
  revokedAt: null,
});

describe('agent FileStore', () => {
  test('uses the file backend when no database is configured', () => {
    expect(agentStoreBackend()).toBe('file');
  });

  test('save / get / byKeyHash / byOwner / all, persisted to .data/agents.json with mode 600', async () => {
    const s = agentStore();
    await s.save(rec('b', '0xowner', 2));
    await s.save(rec('a', '0xowner', 1));
    await s.save(rec('c', '0xother', 3));
    expect((await s.get('a'))?.name).toBe('agent a');
    expect(await s.get('zzz')).toBeNull();
    expect((await s.byKeyHash('hash-c'))?.id).toBe('c');
    expect((await s.byOwner('0xOWNER')).map((r) => r.id)).toEqual(['a', 'b']);
    expect((await s.all()).map((r) => r.id).filter((id) => ['a', 'b', 'c'].includes(id))).toEqual(['a', 'b', 'c']);
    const file = path.join(process.cwd(), '.data', 'agents.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).agents.c.owner).toBe('0xother');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('concurrent saves do not clobber each other', async () => {
    const s = agentStore();
    await Promise.all(Array.from({ length: 25 }, (_, i) => s.save(rec(`p${i}`, '0xpar', 100 + i))));
    expect((await s.byOwner('0xpar')).length).toBe(25);
  });

  test('claimOnce: first claim wins, expired claims are freed', async () => {
    const s = agentStore();
    expect(await s.claimOnce('sig:1', 60)).toBe(true);
    expect(await s.claimOnce('sig:1', 60)).toBe(false);
    expect(await s.claimOnce('sig:short', 0.001)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(await s.claimOnce('sig:short', 60)).toBe(true);
  });

  test('publicRecord never exposes the key hash and reports activity', () => {
    const pub = publicRecord(rec('a', '0xo', 1));
    expect('keyHash' in pub).toBe(false);
    expect(pub.active).toBe(true);
    expect(publicRecord({ ...rec('a', '0xo', 1), keyHash: '' }).active).toBe(false);
    expect(publicRecord({ ...rec('a', '0xo', 1), revokedAt: 5 }).active).toBe(false);
  });
});

describe('NAV history FileStore', () => {
  test('toBucket rounds down to the hour', () => {
    expect(toBucket(7200)).toBe(7200);
    expect(toBucket(7199)).toBe(3600);
    expect(toBucket(0)).toBe(0);
  });

  test('one point per ETF per hour, later writes replace, addresses are case-insensitive, sorted, range-filtered', async () => {
    expect(navHistory.enabled()).toBe(true);
    const etf = '0xAbCd000000000000000000000000000000000001';
    await navHistory.put([{ etf, t: 3600 * 10 + 5, nav: 1, aum: 100, supply: 100 }]);
    await navHistory.put([{ etf, t: 3600 * 10 + 1800, nav: 1.5, aum: 150, supply: 100 }]); // same hour
    await navHistory.put([{ etf, t: 3600 * 9, nav: 0.9, aum: 90, supply: 100 }, { etf, t: 3600 * 12, nav: 2, aum: 200, supply: 100 }]);
    const all = await navHistory.range(etf.toLowerCase(), 0);
    expect(all.map((p) => [p.t, p.nav])).toEqual([[3600 * 9, 0.9], [3600 * 10, 1.5], [3600 * 12, 2]]);
    expect((await navHistory.range(etf, 3600 * 10)).length).toBe(2);
    expect(await navHistory.range('0x0000000000000000000000000000000000000000', 0)).toEqual([]);
  });
});
