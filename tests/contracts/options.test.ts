/**
 * StockOptions end to end on a local anvil chain: LP deposit, fractional buys, sell-back, utilisation cap,
 * settlement, exercise, LP withdrawal, platform fees, cost basis and realised P&L, and the onchain Black-Scholes
 * against src/lib/options-math.ts.
 *
 *   bun test ./tests/contracts/        (needs `anvil` on PATH, or ANVIL_BIN=/path/to/anvil; skips otherwise)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import { exerciseFee, listedExpiries, quoteOption, tradeFee } from '@/lib/options-math';

/** A dev-key signer that tracks its own nonce (a bare Wallet can reuse one between back-to-back txs on anvil). */
type TestSigner = ethers.NonceManager & { address: string };
const testSigner = (key: string, provider: ethers.Provider): TestSigner =>
  Object.assign(new ethers.NonceManager(new ethers.Wallet(key, provider)), { address: new ethers.Wallet(key).address });

const ANVIL = process.env.ANVIL_BIN || 'anvil';
const hasAnvil = spawnSync(ANVIL, ['--version']).status === 0;
const root = path.resolve(import.meta.dir, '../..');
const PORT = 18545 + Math.floor(Math.random() * 1000);
// anvil's first three default dev accounts: owner/LP, trader, second trader
const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
];
const TREASURY = '0x000000000000000000000000000000000000fee5';
const TOKEN = '0xB200000000000000000000D755ffba87BFDF82Ab'; // any address works as an underlying for the feed
const usd = (n: number) => ethers.parseUnits(n.toFixed(6), 6);
const px8 = (n: number) => ethers.parseUnits(n.toFixed(8), 8);
const wadToNum = (v: bigint) => Number(ethers.formatEther(v));

let anvil: ChildProcess | undefined;
let provider: ethers.JsonRpcProvider;
let owner: TestSigner;
let trader: TestSigner;
let other: TestSigner;
let cash: ethers.Contract;
let feed: ethers.Contract;
let options: ethers.Contract;
let iface: ethers.Interface;

function artifacts() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-options-abis-'));
  execFileSync('node', [path.join(root, 'scripts/compile-contracts.mjs'), path.join(root, 'tests/contracts')], {
    env: { ...process.env, ABI_OUT_DIR: out },
    stdio: 'pipe',
  });
  const read = (n: string) => JSON.parse(fs.readFileSync(path.join(out, `${n}.json`), 'utf8'));
  return { options: read('StockOptions'), cash: read('MockCash'), feed: read('MockFeed') };
}

async function deploy(a: { abi: ethers.InterfaceAbi; bytecode: string }, signer: ethers.Signer, ...args: unknown[]) {
  const c = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
  await c.waitForDeployment();
  return c as unknown as ethers.Contract;
}

async function now() {
  return Number((await provider.getBlock('latest'))!.timestamp);
}

async function warpTo(ts: number) {
  await provider.send('evm_setNextBlockTimestamp', [ts]);
  await provider.send('evm_mine', []);
}

/** Decoded custom error name from a reverted call. */
async function revertName(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const data = (e as { data?: string }).data ?? (e as { info?: { error?: { data?: string } } }).info?.error?.data;
    if (data) return iface.parseError(data)?.name ?? data;
    return (e as Error).message;
  }
  return 'did not revert';
}

async function invariant() {
  const p = await options.poolState();
  expect(p.cash).toBeGreaterThanOrEqual(p.locked + p.owed);
}

describe.skipIf(!hasAnvil)('StockOptions on anvil', () => {
  let expiry: number;
  let callId: bigint;
  let putId: bigint;

  beforeAll(async () => {
    const art = artifacts();
    anvil = spawn(ANVIL, ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
    provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${PORT}`, undefined, { staticNetwork: true, polling: true, pollingInterval: 50 } as never);
    for (let i = 0; i < 50; i++) {
      try {
        await provider.getBlockNumber();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    owner = testSigner(KEYS[0], provider);
    trader = testSigner(KEYS[1], provider);
    other = testSigner(KEYS[2], provider);
    cash = await deploy(art.cash, owner);
    feed = await deploy(art.feed, owner);
    options = await deploy(art.options, owner, await cash.getAddress(), await feed.getAddress(), TREASURY, ethers.ZeroAddress, owner.address);
    iface = new ethers.Interface(art.options.abi);

    await (await feed.set(TOKEN, px8(374.35))).wait();
    await (await options.setVolatilities([TOKEN], [ethers.parseEther('0.6')])).wait();
    await (await cash.mint(owner.address, usd(100_000))).wait();
    await (await cash.mint(trader.address, usd(1_000))).wait();
    await (await cash.approve(await options.getAddress(), ethers.MaxUint256)).wait();
    await (await (cash.connect(trader) as ethers.Contract).approve(await options.getAddress(), ethers.MaxUint256)).wait();
    expiry = listedExpiries(await now())[1];
  }, 120_000);

  afterAll(() => anvil?.kill());

  test('LP deposit mints shares 1:1 with dollars in an empty pool', async () => {
    await (await options.addLiquidity(usd(100_000), 0n)).wait();
    const shares = await options.lpShares(owner.address);
    expect(wadToNum(shares)).toBeCloseTo(100_000, 6);
    expect(wadToNum(await options.poolValue())).toBeCloseTo(100_000, 6);
  });

  test('onchain Black-Scholes matches the TypeScript mirror', async () => {
    const t = await now();
    for (const [strike, isCall, vol] of [
      [375, true, 0.6],
      [375, false, 0.6],
      [300, true, 0.6],
      [450, false, 0.6],
      [190, true, 0.6],
      [550, true, 0.6],
    ] as const) {
      const q = await options.quote(TOKEN, px8(strike), expiry, isCall);
      const ts = quoteOption(isCall, 374.35, strike, vol, expiry - t);
      expect(Math.abs(wadToNum(q.fairPerUnit) - ts.fair)).toBeLessThan(Math.max(1e-6 * strike, 1e-9));
      expect(wadToNum(q.askPerUnit)).toBeCloseTo(ts.ask, 4);
      expect(wadToNum(q.collateralPerUnit)).toBe(strike);
    }
  });

  test('buys a fractional call (0.05 share) and a put (0.1 share); the platform takes its fee', async () => {
    const opt = options.connect(trader) as ethers.Contract;
    const before = await cash.balanceOf(trader.address);
    const q = await options.quote(TOKEN, px8(375), expiry, true);
    const expected = ((q.askPerUnit * ethers.parseEther('0.05') + 10n ** 18n - 1n) / 10n ** 18n + 10n ** 12n - 1n) / 10n ** 12n;
    const [premium, fee] = await options.previewBuy(TOKEN, px8(375), expiry, true, ethers.parseEther('0.05'));
    expect(premium).toBe(expected);
    // notional 374.35 * 0.05 = $18.72 -> 0.03% = $0.0056, so the $0.02 floor applies
    expect(fee).toBe(usd(0.02));
    expect(Number(ethers.formatUnits(fee, 6))).toBeCloseTo(tradeFee(374.35 * 0.05, Number(ethers.formatUnits(premium, 6))), 6);
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(375), expiry, true, ethers.parseEther('0.05'), premium))).toBe('Slippage');
    await (await opt.buy(TOKEN, px8(375), expiry, true, ethers.parseEther('0.05'), premium + fee)).wait();
    expect(before - (await cash.balanceOf(trader.address))).toBe(premium + fee);
    expect(await cash.balanceOf(TREASURY)).toBe(fee);
    callId = await options.seriesId(TOKEN, px8(375), expiry, true);
    expect(await options.balanceOf(trader.address, callId)).toBe(ethers.parseEther('0.05'));
    expect(await options.costBasis(trader.address, callId)).toBe((premium + fee) * 10n ** 12n);

    await (await opt.buy(TOKEN, px8(370), expiry, false, ethers.parseEther('0.1'), usd(100))).wait();
    putId = await options.seriesId(TOKEN, px8(370), expiry, false);
    expect(wadToNum(await options.lockedCollateral())).toBeCloseTo(375 * 0.05 + 370 * 0.1, 9);
    expect((await options.getActiveSeries()).length).toBe(2);
    await invariant();
  });

  test('rejects bad listings, slippage and dust sizes', async () => {
    const opt = options.connect(trader) as ethers.Contract;
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(376), expiry, true, ethers.parseEther('1'), usd(1000)))).toBe('BadStrike');
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(600), expiry, true, ethers.parseEther('1'), usd(1000)))).toBe('BadStrike');
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(375), expiry + 3600, true, ethers.parseEther('1'), usd(1000)))).toBe('BadExpiry');
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(375), expiry, true, ethers.parseEther('1'), 1n))).toBe('Slippage');
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(375), expiry, true, 10n ** 14n, usd(1000)))).toBe('SizeTooSmall');
  });

  test('utilisation cap: the pool will not lock more than 80% of its cash', async () => {
    await (await cash.mint(trader.address, usd(1_000_000))).wait();
    const opt = options.connect(trader) as ethers.Contract;
    // 300 shares of a 375 put locks $112.5k > 80% of ~$100k
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(375), expiry, false, ethers.parseEther('300'), usd(1_000_000)))).toBe('InsufficientLiquidity');
  });

  test('sells half the call back at the bid less the fee, realising a loss vs the all-in cost', async () => {
    const opt = options.connect(trader) as ethers.Contract;
    const lockedBefore = await options.lockedCollateral();
    const basisBefore = await options.costBasis(trader.address, callId);
    const size = ethers.parseEther('0.025');
    const [proceeds, fee] = await options.previewSell(callId, size);
    const before = await cash.balanceOf(trader.address);
    const treasuryBefore = await cash.balanceOf(TREASURY);
    await (await opt.sell(callId, size, proceeds)).wait();
    expect((await cash.balanceOf(trader.address)) - before).toBe(proceeds);
    expect((await cash.balanceOf(TREASURY)) - treasuryBefore).toBe(fee);
    expect(wadToNum(lockedBefore - (await options.lockedCollateral()))).toBeCloseTo(375 * 0.025, 9);
    // half the basis is released; buying at ask and selling at bid (minus two fees) right away loses money
    expect(await options.costBasis(trader.address, callId)).toBe(basisBefore - basisBefore / 2n);
    expect(await options.realizedPnl(trader.address)).toBe(proceeds * 10n ** 12n - basisBefore / 2n);
    expect(await options.realizedPnl(trader.address)).toBeLessThan(0n);
    await invariant();
  });

  test('cost basis follows a transfer of the option', async () => {
    const id = await options.seriesId(TOKEN, px8(370), expiry, false);
    const basis = await options.costBasis(trader.address, id);
    const opt = options.connect(trader) as ethers.Contract;
    await (await opt.safeTransferFrom(trader.address, other.address, id, ethers.parseEther('0.04'), '0x')).wait();
    expect(await options.costBasis(other.address, id)).toBe((basis * 4n) / 10n);
    expect(await options.costBasis(trader.address, id)).toBe(basis - (basis * 4n) / 10n);
    await (await (options.connect(other) as ethers.Contract).safeTransferFrom(other.address, trader.address, id, ethers.parseEther('0.04'), '0x')).wait();
    expect(await options.costBasis(trader.address, id)).toBe(basis);
  });

  test('LPs cannot withdraw cash that backs open options', async () => {
    const all = await options.lpShares(owner.address);
    expect(await revertName(options.removeLiquidity.staticCall(all, 0n))).toBe('InsufficientLiquidity');
  });

  test('trading closes 24h before expiry', async () => {
    await warpTo(expiry - 3600);
    const opt = options.connect(trader) as ethers.Contract;
    await (await feed.set(TOKEN, px8(380))).wait();
    expect(await revertName(opt.sell.staticCall(callId, ethers.parseEther('0.01'), 0n))).toBe('TradingClosed');
    expect(await revertName(opt.buy.staticCall(TOKEN, px8(375), expiry, true, ethers.parseEther('0.01'), usd(100)))).toBe('TradingClosed');
  });

  test('settles at the first price after expiry; holders exercise for cash', async () => {
    await warpTo(expiry + 60);
    expect(await revertName(options.settle.staticCall(callId))).toBe('NoSettlementPrice');
    await (await feed.set(TOKEN, px8(400))).wait();
    expect(await options.settleExpired.staticCall()).toBe(2n);
    await (await options.settleExpired()).wait();
    expect((await options.getActiveSeries()).length).toBe(0);
    expect(await options.lockedCollateral()).toBeLessThan(10n); // rounding dust only
    const call = await options.getSeries(callId);
    expect(call.settled).toBe(true);
    expect(wadToNum(call.payoutPerUnit)).toBeCloseTo(25, 9); // 400 - 375
    expect(wadToNum(await options.owedPayouts())).toBeCloseTo(25 * 0.025, 9);
    await invariant();

    const opt = options.connect(trader) as ethers.Contract;
    const before = await cash.balanceOf(trader.address);
    const realizedBefore = await options.realizedPnl(trader.address);
    const basis = await options.costBasis(trader.address, callId);
    const [payout, fee] = await options.previewExercise(callId, ethers.parseEther('0.025'));
    // gross $0.625; fee = min(400 * 0.025 * 0.02%, 12.5% of payout) = $0.002
    expect(fee).toBe(usd(exerciseFee(400 * 0.025, 0.625)));
    expect(payout).toBe(usd(0.625) - fee);
    await (await opt.exercise(callId, ethers.parseEther('0.025'))).wait();
    expect((await cash.balanceOf(trader.address)) - before).toBe(payout);
    expect((await options.realizedPnl(trader.address)) - realizedBefore).toBe(payout * 10n ** 12n - basis);
    // the 370 put expired worthless: exercising just burns it
    const putBasis = await options.costBasis(trader.address, putId);
    const r0 = await options.realizedPnl(trader.address);
    await (await opt.exercise(putId, ethers.parseEther('0.1'))).wait();
    expect(await options.balanceOf(trader.address, putId)).toBe(0n);
    expect((await options.realizedPnl(trader.address)) - r0).toBe(-putBasis); // lost the whole premium + fee
    expect(await options.owedPayouts()).toBeLessThan(10n ** 6n);
  });

  test('the LP exits with the premiums earned and a positive realised P&L', async () => {
    const all = await options.lpShares(owner.address);
    const before = await cash.balanceOf(owner.address);
    await (await options.removeLiquidity(all, 0n)).wait();
    expect(await options.lpCostBasis(owner.address)).toBe(0n);
    expect(wadToNum(await options.lpRealizedPnl(owner.address))).toBeGreaterThan(-1.01); // virtual-share dust only
    const got = Number(ethers.formatUnits((await cash.balanceOf(owner.address)) - before, 6));
    // premiums in minus the 0.625 call payout and sell-back, less ~$1 left behind against the virtual share offset
    expect(got).toBeGreaterThan(99_990);
    expect(got).toBeLessThan(100_100);
  });

  test('calls pay at most the strike per share', async () => {
    const t = await now();
    const e = listedExpiries(t)[0];
    await (await feed.set(TOKEN, px8(100))).wait();
    await (await cash.mint(owner.address, usd(10_000))).wait();
    await (await options.addLiquidity(usd(10_000), 0n)).wait();
    const opt = options.connect(trader) as ethers.Contract;
    await (await opt.buy(TOKEN, px8(100), e, true, ethers.parseEther('1'), usd(100))).wait();
    await warpTo(e + 1);
    await (await feed.set(TOKEN, px8(350))).wait();
    const id = await options.seriesId(TOKEN, px8(100), e, true);
    const before = await cash.balanceOf(trader.address);
    await (await opt.exercise(id, ethers.parseEther('1'))).wait();
    // payout capped at $100, less the 0.02% exercise fee on $350 of notional
    expect((await cash.balanceOf(trader.address)) - before).toBe(usd(100 - 350 * 0.0002));
    expect(wadToNum(await options.protocolFeesUsd())).toBeCloseTo(Number(ethers.formatUnits(await cash.balanceOf(TREASURY), 6)), 9);
    await invariant();
  });
});

test.skipIf(hasAnvil)('StockOptions contract tests skipped: anvil not found (set ANVIL_BIN or install foundry)', () => {});
