// Live smoke test of the options contracts on Base Sepolia, with tiny sizes and two real wallets:
//   A = DEPLOYER_PRIVATE_KEY (LP / writer / market maker), B = STOCK_AGENT_PRIVATE_KEY (trader).
// Pool: B buys a 0.01-share TSLA call, sells half back (P&L booked onchain).
// Book: A writes a covered call and posts it; B lifts part of it (open fee charged); A makes markets in two puts and
//       B trades a bull put spread as ONE fillMany order with spread margin (locks only the strike gap);
//       A cancels the rest of its ask (the pair auto-closes and the stock comes back).
// Every step checks balances and throws on a mismatch. Re-runnable (creates new orders each run).
//
//   node scripts/smoke-options.mjs
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
const state = JSON.parse(fs.readFileSync(path.join(root, 'src/config/deployments/base-sepolia.json'), 'utf8'));
const art = (n) => JSON.parse(fs.readFileSync(path.join(root, `src/lib/abis/${n}.json`), 'utf8')).abi;
const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org');
const A = new ethers.NonceManager(new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider));
const B = new ethers.NonceManager(new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY, provider));
const a = await A.getAddress();
const b = await B.getAddress();
const tokenAbi = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function mint(address,uint256)',
];
const tsla = state.stocks.find((s) => s.symbol === 'TSLAc');
const cashA = new ethers.Contract(state.cashToken.address, tokenAbi, A);
const cashB = cashA.connect(B);
const stockA = new ethers.Contract(tsla.address, tokenAbi, A);
const pool = new ethers.Contract(state.options.address, art('StockOptions'), B);
const bookA = new ethers.Contract(state.optionsBook.address, art('OptionsBook'), A);
const bookB = bookA.connect(B);
const exchange = new ethers.Contract(state.exchange.address, ['function price(address) view returns (uint256)'], provider);
const usd = (n) => ethers.parseUnits(n.toFixed(6), 6);
const fmt = (v) => Number(ethers.formatUnits(v, 6)).toFixed(6);
const size = (n) => ethers.parseEther(String(n));
let step = 0;
async function send(label, p) {
  const r = await (await p).wait();
  console.log(`  ✓ ${++step}. ${label}  ${state.explorer}/tx/${r.hash}`);
  return r;
}
function check(cond, msg) {
  if (!cond) throw new Error(`CHECK FAILED: ${msg}`);
  console.log(`      ok: ${msg}`);
}
/** Balance change of `holder` across the block of receipt `r` (pinned reads: the public RPC can lag behind). */
const delta = async (c, holder, r) => (await c.balanceOf(holder, { blockTag: r.blockNumber })) - (await c.balanceOf(holder, { blockTag: r.blockNumber - 1 }));
const event = (c, r, name) => r.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === name).args;
const posted = (r) => r.logs.map((l) => { try { return bookA.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'OrderPosted').args.orderId;

// ---- setup
const spot = Number(await exchange.price(tsla.address)) / 1e8;
const now = (await provider.getBlock('latest')).timestamp;
const WEEK = 7 * 86400;
const OFF = 86400 + 21 * 3600;
let expiry = Math.floor((now - OFF) / WEEK) * WEEK + OFF;
while (expiry <= now + 86400) expiry += WEEK;
const step5 = (k) => Math.round(k / 5) * 5; // TSLA strikes $250-500 are on a $5 grid
const K = step5(spot);
const k8 = (k) => ethers.parseUnits(String(k), 8);
console.log(`TSLA $${spot}  expiry ${new Date(expiry * 1000).toISOString()}  ATM ${K}\nA ${a}\nB ${b}`);
await send('mint 200 tUSDC to B', cashA.mint(b, usd(200)));
await send('mint 0.05 tTSLAc to A', stockA.mint(a, ethers.parseUnits('0.05', 8)));
if ((await cashA.balanceOf(a)) < usd(100)) await send('mint 200 tUSDC to A (its seed went into the pool)', cashA.mint(a, usd(200)));
for (const [c, spender, label] of [
  [cashB, state.options.address, 'B approves pool'],
  [cashB, state.optionsBook.address, 'B approves book (cash)'],
  [cashA, state.optionsBook.address, 'A approves book (cash)'],
  [stockA, state.optionsBook.address, 'A approves book (stock)'],
]) {
  if ((await c.allowance(await c.runner.getAddress(), spender)) < usd(1000)) await send(label, c.approve(spender, ethers.MaxUint256));
}

// ---- pool: buy a fractional call, sell half back
console.log('\nPool');
const [premium, fee] = await pool.previewBuy(tsla.address, k8(K), expiry, true, size(0.01));
console.log(`  0.01 ${K} call: premium ${fmt(premium)} + fee ${fmt(fee)}`);
const rBuy = await send(`B buys 0.01 TSLA ${K} call from the pool`, pool.buy(tsla.address, k8(K), expiry, true, size(0.01), premium + fee));
const id = await pool.seriesId(tsla.address, k8(K), expiry, true);
const bought = event(pool, rBuy, 'Bought');
check(bought.premium + bought.fee <= premium + fee, `charged ${fmt(bought.premium + bought.fee)} <= preview (time decay only lowers it)`);
check(-(await delta(cashB, b, rBuy)) === bought.premium + bought.fee, 'B paid exactly premium + fee');
const heldBefore = await pool.balanceOf(b, id, { blockTag: rBuy.blockNumber - 1 });
check((await pool.balanceOf(b, id, { blockTag: rBuy.blockNumber })) - heldBefore === size(0.01), 'B received 0.01 of the call');
const [proceeds] = await pool.previewSell(id, size(0.005));
const rSell = await send('B sells 0.005 back to the pool', pool.sell(id, size(0.005), (proceeds * 99n) / 100n));
check((await delta(cashB, b, rSell)) === event(pool, rSell, 'Sold').proceeds, 'B received exactly the sale proceeds');
console.log(`      realised P&L ${Number(ethers.formatEther(await pool.realizedPnl(b))).toFixed(6)} (round trip pays spread + fees, as expected)`);

// ---- book: covered call written and sold
console.log('\nOrder book');
const Kc = step5(spot * 1.03);
const callId = await bookA.seriesId(tsla.address, k8(Kc), expiry, true);
const r1 = await send(`A writes + posts 0.02 covered ${Kc} calls @ $5`, bookA.postOrder(tsla.address, k8(Kc), expiry, true, false, size(0.02), usd(5), true));
const askId = posted(r1);
check(-(await delta(stockA, a, r1)) === ethers.parseUnits('0.02', 8), 'A locked 0.02 shares');
const shortBefore = await bookA.shortSize(a, callId, { blockTag: r1.blockNumber - 1 });
check((await bookA.shortSize(a, callId, { blockTag: r1.blockNumber })) - shortBefore === size(0.02), 'A is short 0.02 more');
const feeBook = await bookA.feeFor(size(0.01), usd(0.05));
const rFill = await send('B lifts 0.01 of the ask', bookB.fill(askId, size(0.01), usd(0.05) + feeBook, false));
check(-(await delta(cashB, b, rFill)) === usd(0.05) + feeBook, `B paid $0.05 premium + $${fmt(feeBook)} open fee`);
check((await delta(cashA, a, rFill)) === usd(0.05) + feeBook, 'A got the premium, and the fee (A is also the treasury)');

// ---- bull put spread as one atomic order with spread margin
const Klo = step5(spot * 0.95);
const Khi = Klo + 5;
const loId = await bookA.seriesId(tsla.address, k8(Klo), expiry, false);
const hiId = await bookA.seriesId(tsla.address, k8(Khi), expiry, false);
const rAsk = await send(`A writes + offers 0.01 ${Klo} puts @ $2`, bookA.postOrder(tsla.address, k8(Klo), expiry, false, false, size(0.01), usd(2), true));
const rBid = await send(`A bids for 0.01 ${Khi} puts @ $3`, bookA.postOrder(tsla.address, k8(Khi), expiry, false, true, size(0.01), usd(3), false));
const legs = [
  { orderId: posted(rAsk), size: size(0.01), writeFirst: false, hedgeId: 0n },
  { orderId: posted(rBid), size: size(0.01), writeFirst: true, hedgeId: loId },
];
const rCombo = await send(`B: bull put spread ${Klo}/${Khi} in ONE transaction (fillMany)`, bookB.fillMany(legs, -usd(0.1)));
const pos = await bookA.hedges(b, hiId, { blockTag: rCombo.blockNumber });
check(pos.size >= size(0.01) && pos.hedgeId === loId, 'B short 0.01 of the higher put, hedged by the lower');
check(pos.extra % usd(0.05) === 0n && pos.extra > 0n, 'spread locks only the $5 gap x 0.01 = $0.05 per spread');
check((await bookA.hedgeLocked(hiId, loId, { blockTag: rCombo.blockNumber })) >= size(0.01), 'hedge long locked in the book');
// B: -0.02 premium -0.02 fee, +0.03 premium -0.02 fee, -0.05 extra
check(-(await delta(cashB, b, rCombo)) === usd(0.02 + 0.02 - 0.03 + 0.02 + 0.05), 'B paid the exact net debit + gap collateral ($0.08, not $3.90)');

// ---- cancel the rest of A's covered-call ask: the pair closes, the shares come back
const rCancel = await send('A cancels the remaining 0.01 call ask', bookA.cancel(askId));
check((await bookA.shortSize(a, callId, { blockTag: rCancel.blockNumber - 1 })) - (await bookA.shortSize(a, callId, { blockTag: rCancel.blockNumber })) === size(0.01), 'cancel closed the unsold 0.01 pair');
check((await delta(stockA, a, rCancel)) === ethers.parseUnits('0.01', 8), '0.01 shares returned to A');

console.log(`\nAll checks passed (${step} transactions). Pool fees collected: $${Number(ethers.formatEther(await pool.protocolFeesUsd())).toFixed(4)}, book fees: $${fmt(await bookA.feesCollected())}`);
