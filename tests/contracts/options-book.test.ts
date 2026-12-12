/**
 * OptionsBook on a local anvil chain: covered calls and cash-secured puts written by users, limit orders, partial
 * fills, the open-only taker fee, buy-to-close auto-netting, settlement in shares (calls) and cash (puts),
 * writer redemption, and cancelling after expiry.
 *
 *   bun test ./tests/contracts/        (needs `anvil` on PATH, or ANVIL_BIN=/path/to/anvil; skips otherwise)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import { listedExpiries } from '@/lib/options-math';

/** A dev-key signer that tracks its own nonce (a bare Wallet can reuse one between back-to-back txs on anvil). */
type TestSigner = ethers.NonceManager & { address: string };
const testSigner = (key: string, provider: ethers.Provider): TestSigner =>
  Object.assign(new ethers.NonceManager(new ethers.Wallet(key, provider)), { address: new ethers.Wallet(key).address });

const ANVIL = process.env.ANVIL_BIN || 'anvil';
const hasAnvil = spawnSync(ANVIL, ['--version']).status === 0;
const root = path.resolve(import.meta.dir, '../..');
const PORT = 19545 + Math.floor(Math.random() * 1000);
const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', // owner
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', // writer
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', // buyer
];
const TREASURY = '0x000000000000000000000000000000000000fee5';
const usd = (n: number) => ethers.parseUnits(n.toFixed(6), 6);
const sh = (n: number) => ethers.parseUnits(n.toFixed(8), 8);
const px8 = (n: number) => ethers.parseUnits(n.toFixed(8), 8);
const size = (n: number) => ethers.parseEther(String(n));

let anvil: ChildProcess | undefined;
let provider: ethers.JsonRpcProvider;
let cash: ethers.Contract;
let stock: ethers.Contract;
let feed: ethers.Contract;
let book: ethers.Contract;
let iface: ethers.Interface;
let writer: TestSigner;
let buyer: TestSigner;

async function deploy(a: { abi: ethers.InterfaceAbi; bytecode: string }, signer: ethers.Signer, ...args: unknown[]) {
  const c = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
  await c.waitForDeployment();
  return c as unknown as ethers.Contract;
}
const as = (c: ethers.Contract, w: ethers.Signer) => c.connect(w) as ethers.Contract;
async function now() {
  return Number((await provider.getBlock('latest'))!.timestamp);
}
async function revertName(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const data = (e as { data?: string }).data ?? (e as { info?: { error?: { data?: string } } }).info?.error?.data;
    return data ? (iface.parseError(data)?.name ?? data) : (e as Error).message;
  }
  return 'did not revert';
}
/** orderId of the last OrderPosted in a receipt */
function postedId(r: ethers.TransactionReceipt) {
  for (const log of r.logs) {
    const ev = (() => {
      try {
        return iface.parseLog(log);
      } catch {
        return null;
      }
    })();
    if (ev?.name === 'OrderPosted') return ev.args.orderId as bigint;
  }
  throw new Error('no OrderPosted');
}

describe.skipIf(!hasAnvil)('OptionsBook on anvil', () => {
  let expiry: number;
  let callId: bigint;
  let putId: bigint;

  beforeAll(async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-book-abis-'));
    execFileSync('node', [path.join(root, 'scripts/compile-contracts.mjs'), path.join(root, 'tests/contracts')], { env: { ...process.env, ABI_OUT_DIR: out }, stdio: 'pipe' });
    const art = (n: string) => JSON.parse(fs.readFileSync(path.join(out, `${n}.json`), 'utf8'));
    anvil = spawn(ANVIL, ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
    provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${PORT}`, undefined, { staticNetwork: true, pollingInterval: 50 } as never);
    for (let i = 0; i < 50; i++) {
      try {
        await provider.getBlockNumber();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const owner = testSigner(KEYS[0], provider);
    writer = testSigner(KEYS[1], provider);
    buyer = testSigner(KEYS[2], provider);
    cash = await deploy(art('MockCash'), owner);
    stock = await deploy(art('MockStock'), owner);
    feed = await deploy(art('MockFeed'), owner);
    book = await deploy(art('OptionsBook'), owner, await cash.getAddress(), await feed.getAddress(), TREASURY, owner.address);
    iface = new ethers.Interface(art('OptionsBook').abi);
    await (await feed.set(await stock.getAddress(), px8(100))).wait();
    await (await book.setListed([await stock.getAddress()], true)).wait();
    for (const w of [writer, buyer]) {
      await (await cash.mint(w.address, usd(10_000))).wait();
      await (await stock.mint(w.address, sh(10))).wait();
      await (await as(cash, w).approve(await book.getAddress(), ethers.MaxUint256)).wait();
      await (await as(stock, w).approve(await book.getAddress(), ethers.MaxUint256)).wait();
    }
    expiry = listedExpiries(await now())[1];
    callId = await book.seriesId(await stock.getAddress(), px8(105), expiry, true);
    putId = await book.seriesId(await stock.getAddress(), px8(95), expiry, false);
  }, 120_000);

  afterAll(() => anvil?.kill());

  test('writes a fractional covered call and posts it for sale: one share locked per call, no fee to post', async () => {
    const before = await stock.balanceOf(writer.address);
    const r = await (await as(book, writer).postOrder(await stock.getAddress(), px8(105), expiry, true, false, size(0.5), usd(2), true)).wait();
    expect(before - (await stock.balanceOf(writer.address))).toBe(sh(0.5));
    expect(await book.shortSize(writer.address, callId)).toBe(size(0.5));
    expect(await book.balanceOf(await book.getAddress(), callId)).toBe(size(0.5)); // escrowed
    expect(await cash.balanceOf(TREASURY)).toBe(0n);
    (globalThis as Record<string, unknown>).askId = postedId(r!);
  });

  test('a buyer lifts part of the ask and pays the open fee; the writer gets the premium', async () => {
    const askId = (globalThis as Record<string, unknown>).askId as bigint;
    const wBefore = await cash.balanceOf(writer.address);
    const bBefore = await cash.balanceOf(buyer.address);
    // 0.2 * $2 = $0.40 premium; fee = max($0.02, 0.2 * $0.01) = $0.02
    expect(await revertName(as(book, buyer).fill.staticCall(askId, size(0.2), usd(0.41), false))).toBe('Slippage');
    await (await as(book, buyer).fill(askId, size(0.2), usd(0.42), false)).wait();
    expect(bBefore - (await cash.balanceOf(buyer.address))).toBe(usd(0.42));
    expect((await cash.balanceOf(writer.address)) - wBefore).toBe(usd(0.4));
    expect(await cash.balanceOf(TREASURY)).toBe(usd(0.02));
    expect(await book.balanceOf(buyer.address, callId)).toBe(size(0.2));
    expect((await book.orders(askId)).remaining).toBe(size(0.3));
    expect(await book.cashFlow(buyer.address, callId)).toBe(-usd(0.42));
    expect(await book.cashFlow(writer.address, callId)).toBe(usd(0.4));
  });

  test('cash-secured put: a writer sells into a bid by writing on the spot (taker opens, pays the fee)', async () => {
    const r = await (await as(book, buyer).postOrder(await stock.getAddress(), px8(95), expiry, false, true, size(1), usd(1.5), false)).wait();
    const bidId = postedId(r!);
    const wBefore = await cash.balanceOf(writer.address);
    await (await as(book, writer).fill(bidId, size(1), usd(1.47), true)).wait();
    // writer: -$95 collateral, +$1.50 premium, -$0.02 fee
    expect(wBefore - (await cash.balanceOf(writer.address))).toBe(usd(95 - 1.5 + 0.02));
    expect(await book.shortSize(writer.address, putId)).toBe(size(1));
    expect(await book.balanceOf(buyer.address, putId)).toBe(size(1));
  });

  test('buying back written options closes the short, releases collateral, and is fee-free', async () => {
    // buyer re-sells 0.4 of the puts; the writer buys them back -> auto-closes 0.4 of the short
    const r = await (await as(book, buyer).postOrder(await stock.getAddress(), px8(95), expiry, false, false, size(0.4), usd(1.2), false)).wait();
    const askId = postedId(r!);
    const fees = await cash.balanceOf(TREASURY);
    const wBefore = await cash.balanceOf(writer.address);
    await (await as(book, writer).fill(askId, size(0.4), usd(0.48), false)).wait();
    expect(await cash.balanceOf(TREASURY)).toBe(fees); // closing is free
    expect(await book.shortSize(writer.address, putId)).toBe(size(0.6));
    expect(await book.balanceOf(writer.address, putId)).toBe(0n);
    // paid $0.48, got $38 collateral back
    expect((await cash.balanceOf(writer.address)) - wBefore).toBe(usd(38 - 0.48));
  });

  test('bull put spread in one transaction: buy the 90 put, write the 95 put against it, lock only the $5 gap', async () => {
    const stockAddr = await stock.getAddress();
    const put90 = await book.seriesId(stockAddr, px8(90), expiry, false);
    // the buyer makes both markets: writes and offers a 90 put, bids for a 95 put
    const askR = await (await as(book, buyer).postOrder(stockAddr, px8(90), expiry, false, false, size(1), usd(0.5), true)).wait();
    const bidR = await (await as(book, buyer).postOrder(stockAddr, px8(95), expiry, false, true, size(1), usd(1.6), false)).wait();
    const legs = [
      { orderId: postedId(askR!), size: size(1), writeFirst: false, hedgeId: 0n },
      { orderId: postedId(bidR!), size: size(1), writeFirst: true, hedgeId: put90 },
    ];
    // pays 0.50 + 0.02 fee, receives 1.60 - 0.02 fee: net +$1.06 credit; demanding more reverts the whole combo
    expect(await revertName(as(book, writer).fillMany.staticCall(legs, usd(1.07)))).toBe('Slippage');
    const before = await cash.balanceOf(writer.address);
    await (await as(book, writer).fillMany(legs, usd(1.06))).wait();
    // credit 1.06 minus $5 extra collateral (the strike gap) = max loss locked, not the $95 strike
    expect(before - (await cash.balanceOf(writer.address))).toBe(usd(5 - 1.06));
    const pos = await book.hedges(writer.address, putId);
    expect(pos.size).toBe(size(1));
    expect(pos.hedgeId).toBe(put90);
    expect(pos.extra).toBe(usd(5));
    expect(await book.hedgeLocked(putId, put90)).toBe(size(1));
    expect(await book.balanceOf(writer.address, put90)).toBe(0n); // the hedge is locked in the book
  });

  test('settles: ITM call pays the holder (S-K)/S shares; writer redeems the rest; puts expire worthless', async () => {
    expect(await revertName(book.settle.staticCall(callId))).toBe('NotExpired');
    await provider.send('evm_setNextBlockTimestamp', [expiry + 60]);
    await provider.send('evm_mine', []);
    expect(await revertName(as(book, buyer).fill.staticCall(1n, size(0.1), usd(10), false))).toBe('Expired');
    await (await feed.set(await stock.getAddress(), px8(120))).wait();
    const bBefore = await stock.balanceOf(buyer.address);
    await (await as(book, buyer).exercise(callId, size(0.2))).wait();
    // 0.2 shares * (120-105)/120 = 0.025 shares ($3 at $120 = 0.2 * $15)
    expect((await stock.balanceOf(buyer.address)) - bBefore).toBe(sh(0.025));

    // the unfilled 0.3 ask: cancelling after settlement returns the longs (no auto-close revert)
    const askId = (globalThis as Record<string, unknown>).askId as bigint;
    await (await as(book, writer).cancel(askId)).wait();
    expect(await book.balanceOf(writer.address, callId)).toBe(size(0.3));
    await (await as(book, writer).exercise(callId, size(0.3))).wait();
    const wBefore = await stock.balanceOf(writer.address);
    await (await as(book, writer).redeem(callId)).wait();
    // writer short 0.5: gets 0.5 * 105/120 = 0.4375 shares back
    expect((await stock.balanceOf(writer.address)) - wBefore).toBe(sh(0.4375));

    // put at 95 with S=120: worthless; writer gets all 0.6 * $95 back
    const cBefore = await cash.balanceOf(writer.address);
    await (await as(book, writer).redeem(putId)).wait();
    // plain short: 0.6 * $95; spread short: worthless hedge + $5 extra - 1 unit rounding buffer
    expect((await cash.balanceOf(writer.address)) - cBefore).toBe(usd(57) + usd(5) - 1n);
    expect(await book.cashFlow(writer.address, putId)).toBe(usd(1.5 - 0.02 - 0.48 + 1.58) - 1n);
    expect((await book.hedges(writer.address, putId)).size).toBe(0n);
    // the 90 put writer gets the full strike back (the hedge it sold was exercised inside the book, worthless)
    const put90 = await book.seriesId(await stock.getAddress(), px8(90), expiry, false);
    const b0 = await cash.balanceOf(buyer.address);
    await (await as(book, buyer).redeem(put90)).wait();
    expect((await cash.balanceOf(buyer.address)) - b0).toBe(usd(90));
    // the buyer's 1 put95 (bought via the bid) expires worthless
    await (await as(book, buyer).exercise(putId, await book.balanceOf(buyer.address, putId))).wait();
  });

  test('the book holds no more than it owes', async () => {
    expect(await cash.balanceOf(await book.getAddress())).toBeLessThan(10n);
    expect(await stock.balanceOf(await book.getAddress())).toBeLessThan(10n);
  });
});

test.skipIf(hasAnvil)('OptionsBook contract tests skipped: anvil not found (set ANVIL_BIN or install foundry)', () => {});
