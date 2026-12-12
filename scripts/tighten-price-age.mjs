// Shortens how old an onchain price may be before trading on it stops, closing the stale-price arbitrage: the real
// price is public, so trading against a price that is hours or days old is a free option (buy before the next push,
// sell after it), paid for by options LPs and, on the desk and ITF cash redemptions, by minted tUSDC.
// Signed by DEPLOYER_PRIVATE_KEY (owner of these contracts); run locally.
//
//   node scripts/tighten-price-age.mjs --plan                 show what would change, send nothing
//   node scripts/tighten-price-age.mjs                        StockOptions + StockDesk
//   node scripts/tighten-price-age.mjs --exchange             also the StockExchange (ITF cash deposits/redemptions)
//
// Env: OPTIONS_MAX_PRICE_AGE_SEC (default 7200), DESK_MAX_PRICE_AGE_SEC (default 7200),
//      EXCHANGE_MAX_PRICE_AGE_SEC (default 10800, only with --exchange).
//
// ONLY RUN THIS ONCE PRICES ARE PUSHED AT LEAST HOURLY (.github/workflows/price-sync.yml, or an hourly Vercel cron on
// a Pro plan). With the daily push, options trading would be closed ~22 hours a day, and with --exchange every ITF's
// cash deposits and redemptions too (in-kind redemptions always stay open). Undo by re-running with larger values.
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const envPath = path.join(root, '.env.local');
const statePath = path.join(root, 'src/config/deployments/base-sepolia.json');
const PLAN = process.argv.includes('--plan');
const EXCHANGE = process.argv.includes('--exchange');

for (const line of fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error('DEPLOYER_PRIVATE_KEY missing from .env.local');
const sec = (name, dflt) => {
  const v = BigInt(process.env[name] ?? dflt);
  if (v < 300n) throw new Error(`${name} must be at least 300 seconds`);
  return v;
};
const OPTIONS_AGE = sec('OPTIONS_MAX_PRICE_AGE_SEC', '7200');
const DESK_AGE = sec('DESK_MAX_PRICE_AGE_SEC', '7200');
const EXCHANGE_AGE = sec('EXCHANGE_MAX_PRICE_AGE_SEC', '10800');

const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org');
if ((await provider.getNetwork()).chainId !== 84532n) throw new Error('RPC is not Base Sepolia');
const wallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const deployer = new ethers.NonceManager(wallet);
const me = wallet.address.toLowerCase();
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));

const fmt = (s) => `${Number(s) / 3600}h`;
async function send(label, fn) {
  if (PLAN) return console.log(`  → would ${label}`);
  const r = await (await fn()).wait();
  console.log(`  ✓ ${label}  ${r.hash}`);
}
async function requireOwner(c, name) {
  const owner = String(await c.owner()).toLowerCase();
  if (owner !== me) throw new Error(`${name} is owned by ${owner}, not the deployer ${me}`);
}

console.log(`Deployer ${wallet.address}${PLAN ? '  (plan only)' : ''}`);

// StockOptions: maxPriceAge is one of setParams' arguments, so re-send the others unchanged.
if (state.options?.address) {
  const names = ['spreadBps', 'minPremiumBps', 'maxUtilizationBps', 'riskFreeRate', 'maxPriceAge', 'tradingCutoff', 'maxExpiry', 'moneynessBandBps', 'maxActiveSeries'];
  const abi = [...names.map((n) => `function ${n}() view returns (uint256)`), `function setParams(${names.map(() => 'uint256').join(',')})`, 'function owner() view returns (address)'];
  const options = new ethers.Contract(state.options.address, abi, deployer);
  const cur = await Promise.all(names.map((n) => options[n]()));
  const at = names.indexOf('maxPriceAge');
  if (cur[at] === OPTIONS_AGE) console.log(`  = StockOptions maxPriceAge already ${fmt(OPTIONS_AGE)}`);
  else {
    await requireOwner(options, 'StockOptions');
    const next = [...cur];
    next[at] = OPTIONS_AGE;
    await send(`set StockOptions maxPriceAge ${fmt(cur[at])} → ${fmt(OPTIONS_AGE)}`, () => options.setParams(...next));
  }
}

// StockDesk (new deployments default to 2h already).
if (state.desk?.address) {
  const desk = new ethers.Contract(state.desk.address, ['function maxPriceAge() view returns (uint256)', 'function setMaxPriceAge(uint256)', 'function owner() view returns (address)'], deployer);
  const cur = await desk.maxPriceAge().catch(() => null);
  if (cur === null) console.log('  ! StockDesk predates the freshness gate: redeploy it (pause the old one with desk.pause())');
  else if (cur === DESK_AGE) console.log(`  = StockDesk maxPriceAge already ${fmt(DESK_AGE)}`);
  else {
    await requireOwner(desk, 'StockDesk');
    await send(`set StockDesk maxPriceAge ${fmt(cur)} → ${fmt(DESK_AGE)}`, () => desk.setMaxPriceAge(DESK_AGE));
  }
}

// StockExchange: the age every ITF checks on cash deposits/redemptions and rebalances. Opt-in.
if (EXCHANGE) {
  const exAbi = ['function maxPriceAge() view returns (uint256)', 'function setMaxPriceAge(uint256)', 'function owner() view returns (address)'];
  const exchange = new ethers.Contract(state.exchange.address, exAbi, deployer);
  const cur = await exchange.maxPriceAge();
  if (cur === EXCHANGE_AGE) console.log(`  = StockExchange maxPriceAge already ${fmt(EXCHANGE_AGE)}`);
  else {
    const owner = String(await exchange.owner()).toLowerCase();
    const label = `set StockExchange maxPriceAge ${fmt(cur)} → ${fmt(EXCHANGE_AGE)}`;
    if (owner === me) await send(label, () => exchange.setMaxPriceAge(EXCHANGE_AGE));
    else if (state.assetLister?.address && owner === state.assetLister.address.toLowerCase()) {
      const lister = new ethers.Contract(state.assetLister.address, ['function execute(bytes) returns (bytes)'], deployer);
      await send(`${label} via AssetLister`, () => lister.execute(new ethers.Interface(exAbi).encodeFunctionData('setMaxPriceAge', [EXCHANGE_AGE])));
    } else throw new Error(`exchange owner ${owner} is neither the deployer nor the AssetLister`);
  }
}

console.log(PLAN ? '\nPlan only. Run without --plan to send.' : '\nDone.');
