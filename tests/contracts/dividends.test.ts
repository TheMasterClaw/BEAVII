/**
 * ITF dividends on a local anvil chain, against the real StockExchange, ETFFactory, StockBasketVault and DividendOracle:
 * Accumulate vs Distribute policy, cash top-ups, mirrored underlying dividends (and the oracle's caps), manager payouts
 * from fund assets, and the holder options: claim, reinvest, auto-reinvest. Fees are zero so the arithmetic is exact.
 *
 *   bun test ./tests/contracts/dividends.test.ts   (needs `anvil` on PATH, or ANVIL_BIN=/path/to/anvil; skips otherwise)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

const ANVIL = process.env.ANVIL_BIN || 'anvil';
const hasAnvil = spawnSync(ANVIL, ['--version']).status === 0;
const root = path.resolve(import.meta.dir, '../..');
const PORT = 20545 + Math.floor(Math.random() * 1000);
const MNEMONIC = 'test test test test test test test test test test test junk';
const devKey = (i: number) => ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).privateKey;
const TREASURY = '0x000000000000000000000000000000000000fee5';
const DAY = 86_400;
const usd = (n: number | string) => ethers.parseUnits(String(n), 6);
const px8 = (n: number | string) => ethers.parseUnits(String(n), 8);
const e18 = (n: number | string) => ethers.parseUnits(String(n), 18);
const ACCUMULATE = 0;
const DISTRIBUTE = 1;

type Art = { abi: ethers.InterfaceAbi; bytecode: string };
let anvil: ChildProcess | undefined;
let provider: ethers.JsonRpcProvider;
let iface: ethers.Interface;
let manager: ethers.NonceManager, alice: ethers.NonceManager, bob: ethers.NonceManager;
let cash: ethers.Contract, stockA: ethers.Contract, stockB: ethers.Contract;
let exchange: ethers.Contract, oracle: ethers.Contract, factory: ethers.Contract, vault: ethers.Contract;
let A: string, B: string;

function artifacts() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-div-abis-'));
  execFileSync('node', [path.join(root, 'scripts/compile-contracts.mjs'), path.join(root, 'tests/contracts')], {
    env: { ...process.env, ABI_OUT_DIR: out },
    stdio: 'pipe',
  });
  const read = (n: string): Art => JSON.parse(fs.readFileSync(path.join(out, `${n}.json`), 'utf8'));
  return {
    token: read('MintBurnToken'),
    exchange: read('StockExchange'),
    vault: read('StockBasketVault'),
    factory: read('ETFFactory'),
    oracle: read('DividendOracle'),
  };
}

async function deploy(a: Art, signer: ethers.Signer, ...args: unknown[]) {
  const c = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
  await c.waitForDeployment();
  return c as unknown as ethers.Contract;
}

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

const as = (c: ethers.Contract, s: ethers.Signer) => c.connect(s) as ethers.Contract;
const send = async (p: Promise<ethers.ContractTransactionResponse>) => (await p).wait();
// Raw RPC: ethers' polling provider can hand back a cached 'latest' block right after a time warp.
const now = async () => Number((await provider.send('eth_getBlockByNumber', ['latest', false])).timestamp);
async function warp(seconds: number) {
  await provider.send('evm_increaseTime', [seconds]);
  await provider.send('evm_mine', []);
}
/** Re-push the same prices so the exchange's maxPriceAge never trips after a warp. */
async function refreshPrices(a = 100, b = 50) {
  await send(exchange.setPrices([await stockA.getAddress(), await stockB.getAddress()], [px8(a), px8(b)]));
}
async function cashInvariant() {
  // The vault's cash is exactly the reserve plus distributed-but-unclaimed dividends (minus floor-rounding dust).
  const bal: bigint = await cash.balanceOf(await vault.getAddress());
  const owed = (await vault.reserveCash()) + (await vault.dividendCash());
  expect(bal).toBe(owed);
}

describe.skipIf(!hasAnvil)('ITF dividends on anvil', () => {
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
    const w = (i: number) => new ethers.NonceManager(new ethers.Wallet(devKey(i), provider));
    [manager, alice, bob] = [w(0), w(1), w(2)];
    [A, B] = [await alice.getAddress(), await bob.getAddress()];
    const me = await manager.getAddress();

    cash = await deploy(art.token, manager, 'tUSDC', 6);
    stockA = await deploy(art.token, manager, 'tAAA', 8);
    stockB = await deploy(art.token, manager, 'tBBB', 18);
    exchange = await deploy(art.exchange, manager, await cash.getAddress(), me, me);
    oracle = await deploy(art.oracle, manager, await exchange.getAddress(), me, me);
    const impl = await deploy(art.vault, manager);
    factory = await deploy(art.factory, manager, await impl.getAddress(), await exchange.getAddress(), TREASURY, 2000, ethers.ZeroAddress, me);
    iface = new ethers.Interface([
      ...(art.vault.abi as never[]),
      ...(art.oracle.abi as never[]).filter((x: { type: string }) => x.type === 'error'),
      ...(art.exchange.abi as never[]).filter((x: { type: string }) => x.type === 'error'),
    ]);

    await send(exchange.setFactory(await factory.getAddress()));
    await send(factory.setDividendOracle(await oracle.getAddress()));
    await send(exchange.setListed([await stockA.getAddress(), await stockB.getAddress()], true));
    await refreshPrices();

    const r = await send(
      factory.createETF({
        name: 'Dividend Test',
        symbol: 'DIVT',
        description: '',
        feeRecipient: ethers.ZeroAddress,
        tokens: [await stockA.getAddress(), await stockB.getAddress()],
        weights: [6000, 4000],
        fees: { managementFeeBps: 0, entryFeeBps: 0, exitFeeBps: 0 },
      }),
    );
    const ev = r!.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'ETFCreated');
    vault = new ethers.Contract(ev!.args.vault, art.vault.abi, manager);

    for (const s of [manager, alice, bob]) {
      const a = await s.getAddress();
      await send(cash.mint(a, usd(100_000)));
      await send(as(cash, s).approve(await vault.getAddress(), ethers.MaxUint256));
    }
    await send(as(vault, alice).deposit(await cash.getAddress(), usd(3_000)));
    await send(as(vault, bob).deposit(await cash.getAddress(), usd(1_000)));
  }, 180_000);

  afterAll(() => anvil?.kill());

  test('new ITFs start on Accumulate and read the factory oracle', async () => {
    expect(Number(await vault.dividendPolicy())).toBe(ACCUMULATE);
    expect(await vault.dividendOracle()).toBe(await oracle.getAddress());
    expect(await vault.getTotalValue()).toBe(e18(4_000));
  });

  test('Accumulate: a top-up raises NAV for every holder, nothing to claim', async () => {
    const navBefore: bigint = await vault.getNetAssetValue();
    await send(vault.fundDividends(usd(400)));
    expect(await vault.reserveCash()).toBe(usd(400));
    expect(await vault.getTotalValue()).toBe(e18(4_400));
    expect(await vault.getNetAssetValue()).toBeGreaterThan(navBefore);
    expect(await vault.dividendOf(A)).toBe(0n);
    expect(await revertName(as(vault, alice).claimDividends.staticCall())).toBe('ZeroAmount');
    await cashInvariant();
  });

  test('Accumulate: a cash redemption pays its share of the reserve', async () => {
    const shares: bigint = (await vault.balanceOf(B)) / 10n;
    const supply: bigint = await vault.totalSupply();
    const reserve: bigint = await vault.reserveCash();
    const before: bigint = await cash.balanceOf(B);
    await send(as(vault, bob).withdraw(shares, await cash.getAddress(), 0));
    const reservePart = (reserve * shares) / supply;
    expect(await vault.reserveCash()).toBe(reserve - reservePart);
    expect((await cash.balanceOf(B)) - before).toBeGreaterThan(reservePart);
    await cashInvariant();
  });

  test('rebalance invests the reserve without changing fund value', async () => {
    const total: bigint = await vault.getTotalValue();
    await send(vault.rebalance());
    expect(await vault.reserveCash()).toBe(0n);
    const after: bigint = await vault.getTotalValue();
    expect(after <= total && total - after < e18('0.000001')).toBe(true);
    await cashInvariant();
  });

  test('payout from fund needs the Distribute policy', async () => {
    expect(await revertName(vault.payDividendFromFund.staticCall(100))).toBe('WrongPolicy');
    expect(await revertName(as(vault, alice).setDividendPolicy.staticCall(DISTRIBUTE))).toBe('OwnableUnauthorizedAccount');
  });

  test('Distribute: a top-up is split pro-rata and claimed as cash', async () => {
    await send(vault.setDividendPolicy(DISTRIBUTE));
    const [sa, sb, supply]: bigint[] = [await vault.balanceOf(A), await vault.balanceOf(B), await vault.totalSupply()];
    await send(vault.fundDividends(usd(1_000)));
    const da: bigint = await vault.dividendOf(A);
    const db: bigint = await vault.dividendOf(B);
    expect(da).toBe((usd(1_000) * sa) / supply);
    expect(db).toBe((usd(1_000) * sb) / supply);
    expect(await vault.reserveCash()).toBe(0n);

    const before: bigint = await cash.balanceOf(A);
    await send(as(vault, alice).claimDividends());
    expect((await cash.balanceOf(A)) - before).toBe(da);
    expect(await vault.dividendOf(A)).toBe(0n);
    expect(await vault.dividendsWithdrawn(A)).toBe(da);
  });

  test('moving shares does not move dividends already earned', async () => {
    const db: bigint = await vault.dividendOf(B);
    expect(db).toBeGreaterThan(0n);
    await send(as(vault, bob).transfer(A, (await vault.balanceOf(B)) / 2n));
    expect(await vault.dividendOf(B)).toBe(db);
    expect(await vault.dividendOf(A)).toBe(0n);
    await send(as(vault, alice).transfer(B, (await vault.balanceOf(A)) / 3n));
  });

  test('reinvest: dividends become shares at NAV, NAV per share unchanged', async () => {
    await refreshPrices();
    const db: bigint = await vault.dividendOf(B);
    const navBefore: bigint = await vault.getNetAssetValue();
    const sharesBefore: bigint = await vault.balanceOf(B);
    await send(as(vault, bob).reinvestDividends());
    expect(await vault.dividendOf(B)).toBe(0n);
    const minted = (await vault.balanceOf(B)) - sharesBefore;
    const valueMinted = (minted * navBefore) / 10n ** 18n;
    expect(valueMinted).toBeLessThanOrEqual(db * 10n ** 12n);
    expect(db * 10n ** 12n - valueMinted).toBeLessThan(e18('0.000001'));
    const navAfter: bigint = await vault.getNetAssetValue();
    expect(navAfter >= navBefore - 1n && navAfter <= navBefore + 1n).toBe(true);
    expect(await vault.reserveCash()).toBe(db);
    await cashInvariant();
  });

  test('underlying dividends under Distribute: that much of the holding is sold and paid out, not to later buyers', async () => {
    const vaultAddr = await vault.getAddress();
    const holdingA: bigint = await stockA.balanceOf(vaultAddr); // 8 decimals, $100 each
    const t = await now();
    await send(oracle.postDividends([await stockA.getAddress()], [px8('0.5')], [t - DAY]));
    expect(await oracle.dividendIndex(await stockA.getAddress())).toBe(px8('0.5'));

    // A deposit after the post collects first, so the new shares don't share in it.
    const [sa, supplyBefore, distBefore]: bigint[] = [await vault.balanceOf(A), await vault.totalSupply(), await vault.totalDividendsDistributed()];
    const daBefore: bigint = await vault.dividendOf(A);
    const r = await send(as(vault, alice).deposit(await cash.getAddress(), usd(500)));
    const expected = (holdingA * px8('0.5')) / 10n ** 8n / 10n ** 2n; // tokens * $0.5 in 6-decimal cash
    const paid = (await vault.totalDividendsDistributed()) - distBefore;
    expect(paid <= expected && expected - paid <= 2n).toBe(true);
    const gotA = (await vault.dividendOf(A)) - daBefore;
    expect(gotA).toBe((paid * sa) / supplyBefore);
    // $0.5 per $100 token: 0.5% of the holding was sold (the deposit then bought more of it back at target weight)
    const ev = r!.logs.map((l) => { try { return vault.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'DividendIncome');
    expect(Number(ev!.args.source)).toBe(0);
    expect(ev!.args.cash).toBe(paid);
    expect(await vault.underlyingDividendIndex(await stockA.getAddress())).toBe(px8('0.5'));
    expect(await vault.collectDividends.staticCall()).toBe(0n);
    await cashInvariant();
  });

  test('underlying dividends under Accumulate: already in the price, so only the index moves', async () => {
    await send(vault.setDividendPolicy(ACCUMULATE));
    const b = await stockB.getAddress();
    const vaultAddr = await vault.getAddress();
    const holdingB: bigint = await stockB.balanceOf(vaultAddr);
    const dist: bigint = await vault.totalDividendsDistributed();
    await send(oracle.postDividends([b], [px8('0.25')], [(await now()) - DAY]));
    await send(vault.collectDividends());
    expect(await vault.underlyingDividendIndex(b)).toBe(px8('0.25'));
    expect(await stockB.balanceOf(vaultAddr)).toBe(holdingB);
    expect(await vault.totalDividendsDistributed()).toBe(dist);
    await send(vault.setDividendPolicy(DISTRIBUTE)); // and switching back doesn't pay that one out
    expect(await vault.collectDividends.staticCall()).toBe(0n);
  });

  test('oracle skips future, stale, too-close and oversized dividends', async () => {
    const a = await stockA.getAddress();
    const b = await stockB.getAddress();
    const t = await now();
    const check = async (tok: string, amt: bigint, ex: number) => Number(await oracle.check(tok, amt, ex));
    expect(await check(b, 0n, t - DAY)).toBe(1); // ZeroAmount
    expect(await check(b, px8(1), t + DAY)).toBe(2); // future ex-date
    expect(await check(b, px8(1), t - 31 * DAY)).toBe(2); // older than MAX_BACKDATE
    expect(await check(a, px8('0.1'), t)).toBe(2); // < MIN_GAP after stockA's last ex-date
    expect(await check(b, px8('0.1'), t)).toBe(2); // < MIN_GAP after stockB's last ex-date
    await warp(21 * DAY);
    await refreshPrices();
    const t2 = await now();
    expect(await check(b, px8('2.51'), t2 - DAY)).toBe(3); // > 5% of $50
    expect(await check(b, px8('2.5'), t2 - DAY)).toBe(0);
    const before = await oracle.dividendIndex(b);
    await send(oracle.postDividends([b, a], [px8(10), px8('0.1')], [t2 - DAY, t2 - 30 * DAY - 10]));
    expect(await oracle.dividendIndex(b)).toBe(before);
    expect(await oracle.dividendIndex(a)).toBe(px8('0.5'));
    expect(await revertName(as(oracle, alice).postDividends.staticCall([b], [px8(1)], [t - DAY]))).toBe('NotAgent');
  });

  test('payout from fund: NAV per share falls by what each share receives; capped and rate-limited', async () => {
    await refreshPrices();
    expect(await revertName(vault.payDividendFromFund.staticCall(1_001))).toBe('PayoutTooLarge');
    expect(await revertName(as(vault, alice).payDividendFromFund.staticCall(100))).toBe('OwnableUnauthorizedAccount');
    const total: bigint = await vault.getTotalValue();
    const navBefore: bigint = await vault.getNetAssetValue();
    const distributedBefore: bigint = await vault.totalDividendsDistributed();
    await send(vault.payDividendFromFund(500)); // 5%
    const paid = (await vault.totalDividendsDistributed()) - distributedBefore;
    const fivePct = total / 20n / 10n ** 12n;
    expect(fivePct - paid <= 2n && paid <= fivePct).toBe(true);
    const navAfter: bigint = await vault.getNetAssetValue();
    const expectedNav = (navBefore * 95n) / 100n;
    expect(navAfter - expectedNav < e18('0.000001') && expectedNav - navAfter < e18('0.000001')).toBe(true);
    expect(await revertName(vault.payDividendFromFund.staticCall(100))).toBe('PayoutCooldown');
    await cashInvariant();
  });

  test('auto-reinvest: opted-in holders are reinvested by anyone, others skipped', async () => {
    await send(as(vault, alice).setAutoReinvest(true));
    await send(as(vault, bob).setAutoReinvest(true));
    await send(as(vault, bob).setAutoReinvest(false));
    expect(await vault.autoReinvestors()).toEqual([A]);
    const [da, db]: bigint[] = [await vault.dividendOf(A), await vault.dividendOf(B)];
    expect(da > 0n && db > 0n).toBe(true);
    const sa: bigint = await vault.balanceOf(A);
    await send(as(vault, bob).reinvestFor([A, B]));
    expect(await vault.dividendOf(A)).toBe(0n);
    expect(await vault.balanceOf(A)).toBeGreaterThan(sa);
    expect(await vault.dividendOf(B)).toBe(db);
    await cashInvariant();
  });

  test('switching back to Accumulate keeps distributed dividends claimable', async () => {
    const db: bigint = await vault.dividendOf(B);
    await send(vault.setDividendPolicy(ACCUMULATE));
    await send(vault.fundDividends(usd(10)));
    expect(await vault.dividendOf(B)).toBe(db);
    const before: bigint = await cash.balanceOf(B);
    await send(as(vault, bob).claimDividends());
    expect((await cash.balanceOf(B)) - before).toBe(db);
    await cashInvariant();
  });

  test('in-kind redemption still works while paused and hands out the reserve', async () => {
    await warp(2 * DAY); // prices go stale-ish; in-kind exits must not care
    await send(vault.emergencyPause());
    const reserve: bigint = await vault.reserveCash();
    expect(reserve).toBeGreaterThan(0n);
    const shares: bigint = await vault.balanceOf(A);
    const supply: bigint = await vault.totalSupply();
    const before: bigint = await cash.balanceOf(A);
    await send(as(vault, alice).withdraw(shares, ethers.ZeroAddress, 0));
    expect((await cash.balanceOf(A)) - before).toBe((reserve * shares) / supply);
    expect(await revertName(as(vault, bob).reinvestDividends.staticCall())).toBe('EnforcedPause');
    await send(vault.emergencyUnpause());
    await cashInvariant();
  });
});
