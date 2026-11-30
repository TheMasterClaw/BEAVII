/** Activity feed: vault-log decoding, the local file store, and leaderboard returns. No network. */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-unit-activity-'));
process.chdir(tmp);

const { toActivity, toActivities } = await import('@/lib/activity/indexer');
const { activityStore } = await import('@/lib/activity/store');
const { periodReturn } = await import('@/components/etf/leaderboard');
const { STOCK_VAULT_ABI } = await import('@/lib/stock-vault');
const cfg = await import('@/config/base-sepolia');

const iface = new ethers.Interface(STOCK_VAULT_ABI);
const VAULT = '0x00000000000000000000000000000000000000aa';
const USER = '0x00000000000000000000000000000000000000bb';
const TX = '0x' + 'ab'.repeat(32);

function log(name: string, args: unknown[], index = 0) {
  const { topics, data } = iface.encodeEventLog(iface.getEvent(name)!, args);
  return { address: VAULT, topics, data, blockNumber: 100, index, transactionHash: TX };
}

describe('toActivity', () => {
  test('a buy carries the buyer, USD value and shares', () => {
    const e = toActivity(log('Deposited', [USER, cfg.CASH_TOKEN.address || ethers.ZeroAddress, 1_000_000n, ethers.parseEther('1'), ethers.parseEther('0.5')]), 1700000000)!;
    expect(e).toMatchObject({ kind: 'buy', actor: USER, usd: 1, shares: 0.5, etf: VAULT, t: 1700000000, id: `${TX}:0` });
  });

  test('a cash redemption reads tUSDC out; an in-kind one has no USD', () => {
    if (cfg.CASH_TOKEN.address) {
      const cash = toActivity(log('Withdrawn', [USER, cfg.CASH_TOKEN.address, ethers.parseEther('2'), 3_500_000n]), 1)!;
      expect(cash).toMatchObject({ kind: 'redeem', usd: 3.5, shares: 2 });
    }
    const kind = toActivity(log('Withdrawn', [USER, ethers.ZeroAddress, ethers.parseEther('2'), 0n]), 1)!;
    expect(kind).toMatchObject({ kind: 'redeem-in-kind', usd: null, shares: 2 });
  });

  test('weights are summarised largest first with stock symbols', () => {
    const [a, b] = cfg.STOCKS;
    const e = toActivity(log('WeightsUpdated', [[a.address, b.address], [2500n, 7500n]]), 1)!;
    expect(e.kind).toBe('weights');
    expect(e.detail).toBe(`${b.symbol} 75% · ${a.symbol} 25%`);
  });

  test('only management fees worth a cent get a feed row; entry and exit fees ride with the buy / redeem', () => {
    expect(toActivity(log('FeesPaid', [0, 1n, 1n, ethers.parseEther('4')]), 1)).toMatchObject({ kind: 'management-fee', usd: 4 });
    expect(toActivity(log('FeesPaid', [0, 1n, 1n, ethers.parseEther('0.001')]), 1)).toBeNull();
    expect(toActivity(log('FeesPaid', [1, 1n, 1n, ethers.parseEther('4')]), 1)).toBeNull();
    expect(toActivity(log('FeesPaid', [2, 1n, 1n, ethers.parseEther('4')]), 1)).toBeNull();
  });

  test('every fee payment also leaves a fee record with the manager share (80/20 split here)', () => {
    const rows = toActivities(log('FeesPaid', [1, ethers.parseEther('0.8'), ethers.parseEther('0.2'), ethers.parseEther('10')], 3), 5);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'fee', detail: 'entry', id: `${TX}:3:fee`, shares: 0.8 });
    expect(rows[0].usd).toBeCloseTo(8, 9);
    const mgmt = toActivities(log('FeesPaid', [0, ethers.parseEther('1'), 0n, ethers.parseEther('2')], 4), 5);
    expect(mgmt.map((e) => e.kind)).toEqual(['management-fee', 'fee']);
    expect(new Set(mgmt.map((e) => e.id)).size).toBe(2);
  });

  test('launch, fee changes, and unknown logs', () => {
    expect(toActivity(log('Initialized', [USER, 'Robots', 'BOT']), 1)).toMatchObject({ kind: 'launch', actor: USER, detail: 'Robots (BOT)' });
    expect(toActivity(log('FeesUpdated', [50, 10, 25]), 1)!.detail).toBe('0.50%/yr · entry 0.10% · exit 0.25%');
    expect(toActivity({ ...log('Rebalanced', [1n]), topics: ['0x' + '00'.repeat(32)] }, 1)).toBeNull();
  });
});

describe('activity FileStore', () => {
  const ev = (id: string, etf: string, block: number, actor: string | null) => ({
    id, etf, block, logIndex: 0, t: block, tx: id, kind: 'buy' as const, actor, usd: 1, shares: 1, detail: null,
  });

  test('stores idempotently, newest first, filtered by ITF or actor', async () => {
    expect(activityStore.enabled()).toBe(true);
    await activityStore.put([ev('a', '0x1', 1, '0xu'), ev('b', '0x2', 3, '0xv'), ev('c', '0x1', 2, null)]);
    await activityStore.put([ev('a', '0x1', 1, '0xu')]); // duplicate is ignored
    expect((await activityStore.query({ limit: 10 })).map((e) => e.id)).toEqual(['b', 'c', 'a']);
    expect((await activityStore.query({ etfs: ['0x1'], limit: 10 })).map((e) => e.id)).toEqual(['c', 'a']);
    expect((await activityStore.query({ actor: '0xU', limit: 10 })).map((e) => e.id)).toEqual(['a']);
    expect((await activityStore.query({ limit: 1 })).map((e) => e.id)).toEqual(['b']);
  });

  test("fee records stay out of feeds unless asked for", async () => {
    await activityStore.put([{ ...ev('fee1', '0x1', 9, null), kind: 'fee' as never }]);
    expect((await activityStore.query({ limit: 1 })).map((e) => e.id)).toEqual(['b']);
    expect((await activityStore.query({ etfs: ['0x1'], kinds: ['fee'], limit: 10 })).map((e) => e.id)).toEqual(['fee1']);
  });

  test('indexer state round-trips', async () => {
    await activityStore.setState({ cursor: 42, vaults: ['0x1'], rejected: [] });
    expect(await activityStore.getState()).toEqual({ cursor: 42, vaults: ['0x1'], rejected: [] });
  });
});

describe('periodReturn', () => {
  const now = 1_000 * 86_400;
  const pts = [
    { t: now - 40 * 86_400, nav: 50, aum: 0 },
    { t: now - 20 * 86_400, nav: 100, aum: 0 },
    { t: now - 5 * 86_400, nav: 105, aum: 0 },
    { t: now, nav: 110, aum: 0 },
  ];
  test('uses the first point inside the window', () => {
    expect(periodReturn(pts, 30, now)).toBeCloseTo(10, 9);
    expect(periodReturn(pts, 7, now)).toBeCloseTo((110 / 105 - 1) * 100, 9);
  });
  test('needs two points', () => {
    expect(periodReturn(pts.slice(-1), 30, now)).toBeNull();
    expect(periodReturn(undefined, 30, now)).toBeNull();
  });
});

describe('collapseLaunches', () => {
  test('folds a launch transaction into one row with its stock count', async () => {
    const { collapseLaunches } = await import('@/components/activity/activity-feed');
    const base = { etf: '0x1', block: 1, t: 1, actor: null, usd: null, shares: null, detail: null };
    const rows = collapseLaunches([
      { ...base, id: 'b', tx: '0xbuy', logIndex: 0, kind: 'buy' },
      { ...base, id: 'l', tx: '0xl', logIndex: 0, kind: 'launch' },
      { ...base, id: 'f', tx: '0xl', logIndex: 1, kind: 'fees-updated' },
      { ...base, id: 'a1', tx: '0xl', logIndex: 2, kind: 'asset-added' },
      { ...base, id: 'a2', tx: '0xl', logIndex: 3, kind: 'asset-added' },
      { ...base, id: 'x', tx: '0xother', logIndex: 0, kind: 'asset-added' },
    ]);
    expect(rows.map((r) => r.id)).toEqual(['b', 'l', 'x']);
    expect(rows[1].shares).toBe(2);
  });
});
