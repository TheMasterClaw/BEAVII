// Seeds the explore shelf with a few example ITFs so a first-time visitor never lands on an empty catalog.
//
//   node scripts/seed-shelf.mjs              dry run: checks tokens, prices and balances, sends nothing
//   node scripts/seed-shelf.mjs --live       creates each missing fund through the factory and buys into it
//   node scripts/seed-shelf.mjs --live --usd 150   tUSDC bought into each new fund (default 200)
//
// Each fund is launched by the deployer with the public createETF (the same path the create page uses), so it is
// an ordinary manager-run ITF, labelled as an example in its description. Re-running skips any fund whose symbol
// the deployer already manages. If the deployer is short of tUSDC, the agent wallet (STOCK_AGENT_PRIVATE_KEY)
// tops it up by transfer; nothing is minted.
//
// Env (.env.local): DEPLOYER_PRIVATE_KEY, optional STOCK_AGENT_PRIVATE_KEY, BASE_SEPOLIA_RPC_URL.
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const envPath = path.join(root, '.env.local');
const deployment = JSON.parse(fs.readFileSync(path.join(root, 'src/config/deployments/base-sepolia.json'), 'utf8'));
const LIVE = process.argv.includes('--live');
const usdArg = process.argv.indexOf('--usd');
const USD_PER_FUND = usdArg > 0 ? Number(process.argv[usdArg + 1]) : 200;
/** Refuse to buy on a price older than this, even when the exchange would still accept it. */
const MAX_SEED_PRICE_AGE_SEC = 48 * 3600;
const EXAMPLE_NOTE = 'Example fund launched by the BEAVII team to show how an ITF works. Testnet only.';

const FUNDS = [
  {
    name: 'AI Infrastructure',
    symbol: 'bAIINF',
    description: `Chips, networking and data-centre builders behind the AI buildout. ${EXAMPLE_NOTE}`,
    symbols: ['NVDAc', 'AMDc', 'AVGOc', 'ARMc', 'MUc', 'ANETc', 'VRTc', 'CRWVc', 'DELLc'],
    fees: { managementFeeBps: 75, entryFeeBps: 10, exitFeeBps: 10 },
  },
  {
    name: 'Dividend Staples',
    symbol: 'bDIVS',
    description: `Long-running dividend payers across consumer staples, health care and energy. ${EXAMPLE_NOTE}`,
    symbols: ['KOc', 'PGc', 'JNJc', 'PMc', 'MRKc', 'CVXc', 'HDc', 'WMTc'],
    fees: { managementFeeBps: 35, entryFeeBps: 0, exitFeeBps: 0 },
  },
  {
    name: 'Crypto Economy',
    symbol: 'bCRYPTO',
    description: `Bitcoin and Ether next to the listed companies that trade, mine and hold them. ${EXAMPLE_NOTE}`,
    symbols: ['tCBBTC', 'tETH', 'HOODc', 'MSTRc', 'CRCLc', 'GLXYc', 'RIOTc', 'CLSKc'],
    weights: [2000, 2000, 1000, 1000, 1000, 1000, 1000, 1000],
    fees: { managementFeeBps: 100, entryFeeBps: 25, exitFeeBps: 25 },
  },
  {
    name: 'Space & Defense',
    symbol: 'bSPACE',
    description: `Launch, satellite and defence names, from new space to the primes. ${EXAMPLE_NOTE}`,
    symbols: ['RKLBc', 'ASTSc', 'LUNRc', 'RDWc', 'KTOSc', 'PLTRc', 'NOCc', 'RTXc'],
    fees: { managementFeeBps: 90, entryFeeBps: 20, exitFeeBps: 20 },
  },
];

// ---------------------------------------------------------------- env
for (const line of fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error('DEPLOYER_PRIVATE_KEY missing from .env.local');
if (!(USD_PER_FUND > 0)) throw new Error('--usd must be a positive number');

const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org', 84532, {
  staticNetwork: true,
  batchMaxCount: 1, // the public RPC caps requests per second; keep calls one at a time
});
const deployerWallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const deployer = new ethers.NonceManager(deployerWallet);
const deployerAddr = deployerWallet.address;

const tokenBySymbol = new Map(
  [...(deployment.stocks ?? []), ...(deployment.cryptos ?? []).map((c) => ({ ...c, symbol: c.testSymbol }))].map((t) => [
    t.symbol,
    t,
  ]),
);
const cash = deployment.cashToken;
const exchange = new ethers.Contract(
  deployment.exchange.address,
  [
    'function isListed(address) view returns (bool)',
    'function priceUpdatedAt(address) view returns (uint256)',
    'function maxPriceAge() view returns (uint256)',
  ],
  provider,
);
// The compiled ABI, not a hand-written one: the fee fields are uint16 onchain, and a mismatched signature
// changes the selector, which the factory rejects with an empty revert.
const factoryAbiFile = JSON.parse(fs.readFileSync(path.join(root, 'src/lib/abis/ETFFactory.json'), 'utf8'));
const factory = new ethers.Contract(deployment.factory.address, factoryAbiFile.abi ?? factoryAbiFile, deployer);
const ERC20 = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)',
  'function symbol() view returns (string)',
];
const VAULT = ['function symbol() view returns (string)', 'function depositWithMin(address token,uint256 amount,uint256 minSharesOut) returns (uint256)'];

const equalWeights = (n) => {
  const base = Math.floor(10_000 / n);
  return Array.from({ length: n }, (_, i) => (i === 0 ? 10_000 - base * (n - 1) : base));
};

async function send(label, txPromise) {
  const tx = await txPromise;
  process.stdout.write(`  ${label} ${tx.hash} ... `);
  const r = await tx.wait();
  if (r.status !== 1) throw new Error(`${label} reverted`);
  console.log('ok');
  return r;
}

// ---------------------------------------------------------------- checks
console.log(`${LIVE ? 'LIVE' : 'DRY RUN'}: seeding the shelf as ${deployerAddr}, ${USD_PER_FUND} tUSDC per new fund\n`);

const existing = new Set();
for (const v of await factory.etfsOf(deployerAddr)) {
  existing.add((await new ethers.Contract(v, VAULT, provider).symbol()).toUpperCase());
}
const todo = FUNDS.filter((f) => !existing.has(f.symbol.toUpperCase()));
for (const f of FUNDS.filter((f) => existing.has(f.symbol.toUpperCase()))) console.log(`= ${f.symbol} already launched, skipping`);
if (!todo.length) {
  console.log('Nothing to do.');
  process.exit(0);
}

const maxAge = Number(await exchange.maxPriceAge());
const now = Math.floor(Date.now() / 1000);
const problems = [];
for (const f of todo) {
  if (f.symbols.length > 20) problems.push(`${f.symbol}: more than 20 assets`);
  if (f.weights && f.weights.reduce((a, b) => a + b, 0) !== 10_000) problems.push(`${f.symbol}: weights do not sum to 10000`);
  for (const sym of f.symbols) {
    const t = tokenBySymbol.get(sym);
    if (!t?.address) {
      problems.push(`${f.symbol}: ${sym} is not in the deployment file`);
      continue;
    }
    const [listed, updated] = [await exchange.isListed(t.address), Number(await exchange.priceUpdatedAt(t.address))];
    const age = now - updated;
    if (!listed) problems.push(`${f.symbol}: ${sym} is not listed on the exchange`);
    else if (age > Math.min(maxAge || Infinity, MAX_SEED_PRICE_AGE_SEC))
      problems.push(`${f.symbol}: ${sym} price is ${(age / 3600).toFixed(1)}h old`);
  }
  console.log(`+ ${f.symbol.padEnd(8)} ${f.name}: ${f.symbols.join(', ')}`);
}
if (problems.length) {
  console.error(`\nNot seeding:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

const cashToken = new ethers.Contract(cash.address, ERC20, deployer);
const need = ethers.parseUnits(String(USD_PER_FUND), cash.decimals) * BigInt(todo.length);
const have = await cashToken.balanceOf(deployerAddr);
const eth = await provider.getBalance(deployerAddr);
console.log(`\nDeployer: ${ethers.formatEther(eth)} ETH, ${ethers.formatUnits(have, cash.decimals)} tUSDC (needs ${ethers.formatUnits(need, cash.decimals)})`);
if (eth < ethers.parseEther('0.003')) throw new Error('Deployer needs more Base Sepolia ETH for gas');

let topUp = 0n;
if (have < need) {
  topUp = need - have;
  if (!process.env.STOCK_AGENT_PRIVATE_KEY) throw new Error('Deployer is short of tUSDC and STOCK_AGENT_PRIVATE_KEY is not set to top it up');
  const agentAddr = new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY).address;
  const agentHas = await cashToken.balanceOf(agentAddr);
  console.log(`Agent ${agentAddr}: ${ethers.formatUnits(agentHas, cash.decimals)} tUSDC; would transfer ${ethers.formatUnits(topUp, cash.decimals)}`);
  if (agentHas < topUp) throw new Error('Agent wallet does not hold enough tUSDC either; lower --usd');
}

if (!LIVE) {
  console.log('\nAll checks passed. Re-run with --live to send.');
  process.exit(0);
}

// ---------------------------------------------------------------- send
if (topUp > 0n) {
  const agent = new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY, provider);
  await send('agent -> deployer tUSDC', new ethers.Contract(cash.address, ERC20, agent).transfer(deployerAddr, topUp));
}

const amount = ethers.parseUnits(String(USD_PER_FUND), cash.decimals);
for (const f of todo) {
  console.log(`\n${f.symbol} ${f.name}`);
  const r = await send(
    'createETF',
    factory.createETF({
      name: f.name,
      symbol: f.symbol,
      description: f.description,
      feeRecipient: ethers.ZeroAddress, // the creator
      tokens: f.symbols.map((s) => tokenBySymbol.get(s).address),
      weights: f.weights ?? equalWeights(f.symbols.length),
      fees: f.fees,
    }),
  );
  const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'ETFCreated');
  const vault = ev.args.vault;
  await send('approve tUSDC', cashToken.approve(vault, amount));
  await send(`buy ${USD_PER_FUND} tUSDC`, new ethers.Contract(vault, VAULT, deployer).depositWithMin(cash.address, amount, 1n));
  console.log(`  ${deployment.explorer}/address/${vault}`);
}
console.log('\nDone. The shelf cache refreshes within 30s.');
