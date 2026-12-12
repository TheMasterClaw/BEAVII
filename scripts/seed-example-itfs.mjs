// Launches and funds a few example ITFs on Base Sepolia so the shelf is not empty on first visit.
// Signed by SEED_PRIVATE_KEY, else DEPLOYER_PRIVATE_KEY (the bMAG7 manager); that wallet becomes their manager.
//
//   node scripts/seed-example-itfs.mjs            plan only: checks every basket and prices, sends nothing
//   node scripts/seed-example-itfs.mjs --send     launch the missing ITFs and make the first deposit into each
//
// Env: SEED_DEPOSIT_USDC (default 250) tUSDC deposited into each new ITF.
//
// Idempotent: an ITF whose symbol this wallet already manages is skipped, so a failed run can be re-run.
// Cash deposits need fresh onchain prices (StockExchange.maxPriceAge). If any basket stock is stale the script stops
// before sending anything: run the price sync first (GET /api/stocks/agent with CRON_SECRET).
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const envPath = path.join(root, '.env.local');
for (const line of fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
const KEY = process.env.SEED_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY;
if (!KEY) throw new Error('SEED_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY missing from .env.local');
const SEND = process.argv.includes('--send');
const DEPOSIT = Number(process.env.SEED_DEPOSIT_USDC ?? 250);
if (!(DEPOSIT > 0)) throw new Error('SEED_DEPOSIT_USDC must be a positive number');

const json = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
const DEP = json('src/config/deployments/base-sepolia.json');
const FactoryABI = json('src/lib/abis/ETFFactory.json').abi;
const VaultABI = json('src/lib/abis/StockBasketVault.json').abi;
const ExchangeABI = json('src/lib/abis/StockExchange.json').abi;
const B20 = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function mint(address,uint256)',
];

/** Equal weights in bps summing to exactly 10,000; the remainder goes to the first stocks. */
const equal = (n) => Array.from({ length: n }, (_, i) => Math.floor(10_000 / n) + (i < 10_000 % n ? 1 : 0));

const FUNDS = [
  {
    name: 'BEAVII Chipmakers',
    symbol: 'bCHIP',
    description: 'Equal-weight basket of seven semiconductor leaders, from GPU designers to memory makers.',
    stocks: ['NVDAc', 'AMDc', 'AVGOc', 'INTCc', 'QCOMc', 'MUc', 'ARMc'],
    fees: { managementFeeBps: 75, entryFeeBps: 0, exitFeeBps: 0 },
  },
  {
    name: 'BEAVII Cloud & Software',
    symbol: 'bCLOUD',
    description: 'Enterprise software and cloud platforms: databases, security, analytics and productivity.',
    stocks: ['MSFTc', 'ORCLc', 'CRMc', 'ADBEc', 'SNOWc', 'CRWDc', 'PLTRc'],
    fees: { managementFeeBps: 75, entryFeeBps: 0, exitFeeBps: 0 },
  },
  {
    name: 'BEAVII Fintech & Banks',
    symbol: 'bFIN',
    description: 'Payments networks, brokers and big banks: where money moves, old and new.',
    stocks: ['Vc', 'PYPLc', 'XYZc', 'HOODc', 'JPMc', 'GSc', 'BACc'],
    fees: { managementFeeBps: 60, entryFeeBps: 10, exitFeeBps: 10 },
  },
  {
    name: 'BEAVII Steady Dividends',
    symbol: 'bDIV',
    description: 'Defensive large caps with long dividend records: staples, healthcare and energy.',
    stocks: ['KOc', 'PEPc', 'PGc', 'JNJc', 'WMTc', 'MCDc', 'XOMc'],
    fees: { managementFeeBps: 40, entryFeeBps: 0, exitFeeBps: 0 },
  },
];

const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org', 84532, { staticNetwork: true });
// Nonces are counted locally (see syncNonce): the public RPC is load-balanced and can return a stale pending nonce
// right after a confirmation, which made back-to-back sends collide ("replacement fee too low").
const wallet = new ethers.Wallet(KEY, provider);
const factory = new ethers.Contract(DEP.factory.address, FactoryABI, wallet);
const exchange = new ethers.Contract(DEP.exchange.address, ExchangeABI, provider);
const cash = new ethers.Contract(DEP.cashToken.address, B20, wallet);
const usdc = (n) => ethers.parseUnits(String(n), DEP.cashToken.decimals);
const bySymbol = new Map(DEP.stocks.map((s) => [s.symbol, s]));

/** The load-balanced public RPC can answer with a stale nonce: take the highest of a few reads. */
async function syncNonce() {
  const reads = [];
  for (let i = 0; i < 4; i++) reads.push(await provider.getTransactionCount(wallet.address, 'pending'));
  wallet.nonce = Math.max(...reads);
}

/** Send with an explicit nonce; on a nonce clash, resync and retry once. `make` builds the call for a nonce. */
async function send(label, make) {
  let tx;
  for (let attempt = 0; ; attempt++) {
    try {
      tx = await make({ nonce: wallet.nonce });
      wallet.nonce++;
      break;
    } catch (e) {
      if (attempt > 0 || !['NONCE_EXPIRED', 'REPLACEMENT_UNDERPRICED'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 3000));
      await syncNonce();
    }
  }
  process.stdout.write(`  ${label}: ${DEP.explorer ?? 'https://sepolia.basescan.org'}/tx/${tx.hash} … `);
  const r = await tx.wait();
  if (r?.status !== 1) throw new Error(`${label} reverted`);
  console.log('ok');
  await new Promise((res) => setTimeout(res, 2500)); // let every RPC node see it before the next gas estimate
  return r;
}

console.log(`${SEND ? 'SENDING' : 'PLAN ONLY (pass --send to execute)'} from ${wallet.address}\n`);

// 1. Which funds does this wallet already manage?
const managed = await factory.etfsOf(wallet.address);
// symbol -> { address, empty }. A seed ITF that exists but has no shares (a run that failed between create and
// deposit) is funded, not launched again.
const existing = new Map(
  await Promise.all(
    managed.map(async (a) => {
      const v = new ethers.Contract(a, VaultABI, provider);
      const [sym, supply] = await Promise.all([v.symbol(), v.totalSupply()]);
      return [sym.toLowerCase(), { address: a, empty: supply === 0n }];
    }),
  ),
);
const todo = FUNDS.filter((f) => !existing.has(f.symbol.toLowerCase()) || existing.get(f.symbol.toLowerCase()).empty);
for (const f of todo) f.vault = existing.get(f.symbol.toLowerCase())?.address;
for (const f of FUNDS.filter((f) => !todo.includes(f))) console.log(`skip ${f.symbol}: already launched and funded`);
if (!todo.length) {
  console.log('Nothing to do.');
  process.exit(0);
}

// 2. Every stock exists, is listed, and has a fresh price.
const maxAge = Number(await exchange.maxPriceAge());
const now = Math.floor(Date.now() / 1000);
const problems = [];
for (const f of todo) {
  f.tokens = [];
  for (const sym of f.stocks) {
    const s = bySymbol.get(sym);
    if (!s?.address) {
      problems.push(`${f.symbol}: ${sym} is not in the deployment`);
      continue;
    }
    f.tokens.push(s.address);
    const [listed, updatedAt] = await Promise.all([exchange.isListed(s.address), exchange.priceUpdatedAt(s.address)]);
    const age = now - Number(updatedAt);
    if (!listed) problems.push(`${f.symbol}: ${sym} is not listed on the exchange`);
    else if (maxAge > 0 && age > maxAge) problems.push(`${f.symbol}: ${sym} price is ${Math.round(age / 3600)}h old (max ${Math.round(maxAge / 3600)}h)`);
  }
  f.weights = equal(f.tokens.length);
}
if (problems.length) {
  console.error(`Cannot seed:\n  ${problems.join('\n  ')}`);
  if (problems.some((p) => p.includes('price is'))) console.error('\nPush prices first: GET /api/stocks/agent with the CRON_SECRET bearer token.');
  process.exit(1);
}

// 3. The factory accepts each fund (static call; nothing sent).
const params = (f) => ({
  name: f.name,
  symbol: f.symbol,
  description: f.description,
  feeRecipient: ethers.ZeroAddress,
  tokens: f.tokens,
  weights: f.weights,
  fees: f.fees,
});
for (const f of todo) if (!f.vault) await factory.createETF.staticCall(params(f));

// 4. Enough tUSDC and gas.
const need = usdc(DEPOSIT) * BigInt(todo.length);
const have = await cash.balanceOf(wallet.address);
const canMint = have >= need || (await cash.mint.staticCall(wallet.address, need - have).then(() => true, () => false));
const eth = await provider.getBalance(wallet.address);

for (const f of todo) {
  const fee = `${f.fees.managementFeeBps / 100}%/yr${f.fees.entryFeeBps ? `, ${f.fees.entryFeeBps / 100}% in/out` : ''}`;
  console.log(`${f.vault ? 'fund  ' : 'launch'} ${f.symbol.padEnd(7)} ${f.name} · ${f.stocks.join(' ')} · ${fee} · deposit ${DEPOSIT} tUSDC`);
}
console.log(`\ntUSDC: have ${ethers.formatUnits(have, 6)}, need ${ethers.formatUnits(need, 6)}${have < need ? (canMint ? ' (will mint the rest)' : ' (CANNOT MINT: fund this wallet first)') : ''}`);
console.log(`ETH:   ${ethers.formatEther(eth)}`);
if (!canMint) process.exit(1);
if (eth < ethers.parseEther('0.002')) {
  console.error('Too little ETH for gas; top up from the Base Sepolia faucet.');
  process.exit(1);
}
if (!SEND) {
  console.log('\nAll checks passed. Re-run with --send to launch.');
  process.exit(0);
}

// 5. Send.
console.log('');
await syncNonce();
if (have < need) await send('mint tUSDC', (o) => cash.mint(wallet.address, need - have, o));
for (const f of todo) {
  console.log(f.symbol);
  let addr = f.vault;
  if (!addr) {
    const r = await send('create', (o) => factory.createETF(params(f), o));
    const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'ETFCreated');
    if (!ev) throw new Error(`${f.symbol}: no ETFCreated event`);
    addr = ev.args.vault;
  }
  const vault = new ethers.Contract(addr, VaultABI, wallet);
  if ((await cash.allowance(wallet.address, addr)) < usdc(DEPOSIT)) await send('approve', (o) => cash.approve(addr, usdc(DEPOSIT), o));
  await send(`deposit ${DEPOSIT} tUSDC`, (o) => vault.depositWithMin(DEP.cashToken.address, usdc(DEPOSIT), 0, o));
  console.log(`  → /dashboard/etfs/${addr}`);
}
console.log('\nDone. The ITF list is cached for ~30s, so the homepage picks them up within a minute.');
