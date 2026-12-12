/**
 * StockDesk on a local anvil chain, against the real StockExchange: buy and sell at the onchain price, fee to the
 * treasury, slippage guard, stale prices, unlisted tokens, pause, and that the desk never keeps a balance.
 *
 *   bun test ./tests/contracts/desk.test.ts        (needs `anvil` on PATH, or ANVIL_BIN=/path/to/anvil; skips otherwise)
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
const PORT = 19545 + Math.floor(Math.random() * 1000);
// anvil's default dev accounts 0 and 1
const MNEMONIC = 'test test test test test test test test test test test junk';
const devKey = (i: number) => ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).privateKey;
const TREASURY = '0x000000000000000000000000000000000000fee5';
const usd = (n: number) => ethers.parseUnits(String(n), 6);
const px8 = (n: number) => ethers.parseUnits(String(n), 8);

let anvil: ChildProcess | undefined;
let provider: ethers.JsonRpcProvider;
let owner: ethers.Wallet;
let trader: ethers.Wallet;
let ownerSigner: ethers.NonceManager;
let traderSigner: ethers.NonceManager;
let cash: ethers.Contract;
let stock: ethers.Contract;
let unlisted: ethers.Contract;
let exchange: ethers.Contract;
let desk: ethers.Contract;
let iface: ethers.Interface;

function artifacts() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-desk-abis-'));
  execFileSync('node', [path.join(root, 'scripts/compile-contracts.mjs'), path.join(root, 'tests/contracts')], {
    env: { ...process.env, ABI_OUT_DIR: out },
    stdio: 'pipe',
  });
  const read = (n: string) => JSON.parse(fs.readFileSync(path.join(out, `${n}.json`), 'utf8'));
  return { desk: read('StockDesk'), exchange: read('StockExchange'), token: read('MintBurnToken') };
}

async function deploy(a: { abi: ethers.InterfaceAbi; bytecode: string }, signer: ethers.Signer, ...args: unknown[]) {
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

const asTrader = (c: ethers.Contract) => c.connect(traderSigner) as ethers.Contract;

describe.skipIf(!hasAnvil)('StockDesk on anvil', () => {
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
    owner = new ethers.Wallet(devKey(0), provider);
    trader = new ethers.Wallet(devKey(1), provider);
    ownerSigner = new ethers.NonceManager(owner);
    traderSigner = new ethers.NonceManager(trader);
    cash = await deploy(art.token, ownerSigner, 'tUSDC', 6);
    stock = await deploy(art.token, ownerSigner, 'tTSLAc', 8);
    unlisted = await deploy(art.token, ownerSigner, 'tNOPE', 8);
    exchange = await deploy(art.exchange, ownerSigner, await cash.getAddress(), owner.address, owner.address);
    desk = await deploy(art.desk, ownerSigner, await exchange.getAddress(), TREASURY, 10, owner.address); // 0.10% fee
    iface = new ethers.Interface([...art.desk.abi, ...art.exchange.abi.filter((x: { type: string }) => x.type === 'error')]);

    await (await exchange.setListed([await stock.getAddress()], true)).wait();
    await (await exchange.setPrices([await stock.getAddress(), await unlisted.getAddress()], [px8(400), px8(1)])).wait();
    await (await exchange.registerVault(await desk.getAddress())).wait();
    await (await cash.mint(trader.address, usd(10_000))).wait();
    await (await asTrader(cash).approve(await desk.getAddress(), ethers.MaxUint256)).wait();
    await (await asTrader(stock).approve(await desk.getAddress(), ethers.MaxUint256)).wait();
  }, 120_000);

  afterAll(() => anvil?.kill());

  test('buy: $1,000 at $400 with a 0.1% fee mints 2.4975 shares; fee to treasury, rest burned', async () => {
    const supplyBefore = await cash.totalSupply();
    const [quote, fee] = await desk.quoteBuy(await stock.getAddress(), usd(1_000));
    expect(quote).toBe(ethers.parseUnits('2.4975', 8));
    expect(fee).toBe(usd(1));
    await (await asTrader(desk).buy(await stock.getAddress(), usd(1_000), quote)).wait();
    expect(await stock.balanceOf(trader.address)).toBe(quote);
    expect(await cash.balanceOf(trader.address)).toBe(usd(9_000));
    expect(await cash.balanceOf(TREASURY)).toBe(usd(1));
    expect(await cash.totalSupply()).toBe(supplyBefore - usd(999));
  });

  test('sell: half the shares at $500 pays out after the fee', async () => {
    await (await exchange.setPrices([await stock.getAddress()], [px8(500)])).wait();
    const half = ethers.parseUnits('1.24875', 8);
    const [out, fee] = await desk.quoteSell(await stock.getAddress(), half);
    expect(out + fee).toBe(ethers.parseUnits('624.375', 6));
    await (await asTrader(desk).sell(await stock.getAddress(), half, out)).wait();
    expect(await stock.balanceOf(trader.address)).toBe(half);
    expect(await cash.balanceOf(trader.address)).toBe(usd(9_000) + out);
    expect(await cash.balanceOf(TREASURY)).toBe(usd(1) + fee);
  });

  test('the desk and exchange never keep a balance', async () => {
    for (const a of [await desk.getAddress(), await exchange.getAddress()]) {
      expect(await cash.balanceOf(a)).toBe(0n);
      expect(await stock.balanceOf(a)).toBe(0n);
    }
  });

  test('slippage: a min output above the quote reverts', async () => {
    const [q] = await desk.quoteBuy(await stock.getAddress(), usd(100));
    expect(await revertName(asTrader(desk).buy.staticCall(await stock.getAddress(), usd(100), q + 1n))).toBe('Slippage');
    const [s] = await desk.quoteSell(await stock.getAddress(), 1000n);
    expect(await revertName(asTrader(desk).sell.staticCall(await stock.getAddress(), 1000n, s + 1n))).toBe('Slippage');
  });

  test('rejects zero amounts, unlisted tokens and the cash token', async () => {
    expect(await revertName(asTrader(desk).buy.staticCall(await stock.getAddress(), 0n, 0n))).toBe('ZeroAmount');
    expect(await revertName(asTrader(desk).buy.staticCall(await unlisted.getAddress(), usd(10), 0n))).toBe('NotListed');
    expect(await revertName(asTrader(desk).buy.staticCall(await cash.getAddress(), usd(10), 0n))).toBe('NotListed');
  });

  test('a dust buy that rounds to zero shares reverts instead of eating the cash', async () => {
    expect(await revertName(asTrader(desk).buy.staticCall(await stock.getAddress(), 1n, 0n))).toBe('Slippage');
  });

  test('pause stops trading; only the owner can pause or set fees', async () => {
    expect(await revertName(asTrader(desk).pause.staticCall())).toBe('OwnableUnauthorizedAccount');
    expect(await revertName(desk.setFee.staticCall(101, TREASURY))).toBe('FeeTooHigh');
    await (await desk.pause()).wait();
    expect(await revertName(asTrader(desk).buy.staticCall(await stock.getAddress(), usd(10), 0n))).toBe('EnforcedPause');
    await (await desk.unpause()).wait();
  });

  test('trades only on a recent price: 3h without a push pauses the desk while the exchange still accepts it', async () => {
    await (await exchange.setPrices([await stock.getAddress()], [px8(500)])).wait();
    expect(await asTrader(desk).buy.staticCall(await stock.getAddress(), usd(10), 0n)).toBeGreaterThan(0n);
    await provider.send('evm_increaseTime', [3 * 3600]);
    await provider.send('evm_mine', []);
    expect(await exchange.checkedPrice(await stock.getAddress())).toBe(px8(500)); // fine for valuing ITFs
    expect(await revertName(asTrader(desk).buy.staticCall(await stock.getAddress(), usd(10), 0n))).toBe('StalePrice');
    expect(await revertName(asTrader(desk).sell.staticCall(await stock.getAddress(), 1000n, 0n))).toBe('StalePrice');
    // The owner can widen it, within bounds; a fresh push reopens trading either way.
    expect(await revertName(desk.setMaxPriceAge.staticCall(2 * 24 * 3600))).toBe('BadPriceAge');
    expect(await revertName(asTrader(desk).setMaxPriceAge.staticCall(3600))).toBe('OwnableUnauthorizedAccount');
    await (await exchange.setPrices([await stock.getAddress()], [px8(500)])).wait();
    expect(await asTrader(desk).buy.staticCall(await stock.getAddress(), usd(10), 0n)).toBeGreaterThan(0n);
  });

  test('the fee rounds up, so dust-sized trades still pay it', async () => {
    const [, fee] = await desk.quoteBuy(await stock.getAddress(), 999n); // 999 * 0.1% = 0.999 units
    expect(fee).toBe(1n);
  });

  test('a stale price blocks trading', async () => {
    await provider.send('evm_increaseTime', [8 * 24 * 3600]);
    await provider.send('evm_mine', []);
    expect(await revertName(asTrader(desk).buy.staticCall(await stock.getAddress(), usd(10), 0n))).toBe('StalePrice');
    expect(await revertName(asTrader(desk).sell.staticCall(await stock.getAddress(), 1000n, 0n))).toBe('StalePrice');
  });
});
