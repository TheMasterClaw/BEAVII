// Creates a Base Sepolia B-20 test token for each of the top N Base assets by market cap (CoinMarketCap): coins with
// a contract on Base mainnet, plus ETH (native on Base). So ITFs can hold Base crypto next to tokenized stocks.
// Each token is named "<name> (Test)", symbol "t<SYMBOL>",
// 18 decimals, and is keyed by its CMC id (symbols are not unique on CMC).
//
// What it does, all re-runnable (addresses are deterministic from the CMC id; finished steps are skipped):
//   1. fetch the top N listings from CMC (tokenized stocks and coins too cheap for 8-decimal prices are skipped)
//   2. create missing tokens, granting MINT_ROLE + BURN_ROLE to the deployer (faucet) and the StockExchange
//   3. list them on the StockExchange and seed a price for any token that has none yet
// Only `cryptos[]` in the deployment JSON is written; the file is re-read before each save.
// After this, the price agent (/api/stocks/agent) keeps crypto prices current from CMC.
//
// Usage: node scripts/create-crypto-tokens.mjs [--top 500] [--min-mcap 1000000] [--limit N] [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { exchangeOwner } from './lib/exchange-owner.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const outPath = path.join(root, 'src/config/deployments/base-sepolia.json');
const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? Number(args[args.indexOf(k) + 1]) : d);
const TOP = arg('--top', 500);
const LIMIT = arg('--limit', Infinity);
const DRY = args.includes('--dry-run');
const CHAIN_ID = 84532n;
const B20_FACTORY = '0xB20f000000000000000000000000000000000000';
const SALT_PREFIX = process.env.B20_CRYPTO_SALT_PREFIX || 'beavii-crypto-v1';
const MAX_SUPPLY_CAP = (1n << 128n) - 1n;
const DECIMALS = 18;
const CHUNK = 25; // txs in flight at once
const LIST_BATCH = 100;
// Exchange prices have 8 decimals; below $0.000001 a price tick is >1% of the price, too coarse to mint/redeem at.
const MIN_PRICE_USD = 1e-6;
const MIN_MCAP = arg('--min-mcap', 1_000_000); // USD
const EXCLUDED_TAGS = new Set(['tokenized-stock']); // those are covered by the Coinbase stock tokens
const MINT_ROLE = ethers.id('MINT_ROLE');
const BURN_ROLE = ethers.id('BURN_ROLE');

for (const line of fs.existsSync(path.join(root, '.env.local')) ? fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
if (!process.env.CMC_API_KEY) throw new Error('CMC_API_KEY missing');
if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error('DEPLOYER_PRIVATE_KEY missing (run scripts/deploy-base-sepolia.mjs once to generate it)');

const readState = () => (fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : {});
const exchangeAddr = readState().exchange?.address;
if (!exchangeAddr) throw new Error('deployment.exchange.address is not set. Deploy the StockExchange first (scripts/deploy-base-sepolia.mjs).');

// ---------------------------------------------------------------- CMC catalog
async function cmc(p, params) {
  const res = await fetch(`https://pro-api.coinmarketcap.com${p}?${new URLSearchParams(params)}`, {
    headers: { 'X-CMC_PRO_API_KEY': process.env.CMC_API_KEY, Accept: 'application/json' },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.status?.error_code) throw new Error(`CoinMarketCap ${res.status}: ${body?.status?.error_message ?? 'request failed'}`);
  return body.data;
}
// Base assets only: coins with a contract on Base mainnet (per CMC /info, which lists every chain a coin is on),
// plus ETH, which is native on Base (mirrored by WETH). Ranked by actual market cap, not cmc_rank: CMC leaves
// wrapped tokens nearly unranked (cbBTC, $6B, sits at #7600), and they are exactly the main Base assets.
// MIN_MCAP keeps out squatters that reuse a big ticker (a $0.001 "BTC" token) and dead long-tail coins.
const ETH_ID = 1027;
const BASE_WETH = '0x4200000000000000000000000000000000000006';
const raw = [];
for (let start = 1; ; start += 5000) {
  const page = await cmc('/v1/cryptocurrency/listings/latest', { start: String(start), limit: '5000', convert: 'USD' });
  raw.push(...(page ?? []));
  if (!page || page.length < 5000) break;
}
const mcap = (c) => c.quote?.USD?.market_cap || 0;
const candidates = raw
  .filter((c) => !(c.tags ?? []).some((t) => EXCLUDED_TAGS.has(t)))
  .filter((c) => (c.quote?.USD?.price ?? 0) >= MIN_PRICE_USD && mcap(c) >= MIN_MCAP)
  .sort((a, b) => mcap(b) - mcap(a));
const isBase = (p) => p?.coin?.slug === 'base' || p?.slug === 'base' || p?.name === 'Base';
const baseAddress = new Map([[ETH_ID, BASE_WETH]]);
for (const c of candidates) if (isBase(c.platform) && c.platform.token_address) baseAddress.set(c.id, c.platform.token_address);
const found = (n) => candidates.slice(0, n).filter((c) => baseAddress.has(c.id)).length;
let scanned = 0;
for (let i = 0; i < candidates.length && found(i) < TOP; i += 200) {
  const ids = candidates.slice(i, i + 200).map((c) => c.id).filter((id) => !baseAddress.has(id));
  scanned = Math.min(i + 200, candidates.length);
  if (!ids.length) continue;
  const info = await cmc('/v2/cryptocurrency/info', { id: ids.join(','), skip_invalid: 'true', aux: 'platform' });
  for (const [id, meta] of Object.entries(info ?? {})) {
    const base = (meta.contract_address ?? []).find((x) => isBase(x.platform));
    if (base?.contract_address) baseAddress.set(Number(id), base.contract_address);
  }
}
// One test token per Base contract: the bigger listing wins (ETH over WETH, which share 0x4200..0006).
const seen = new Set();
const coins = candidates
  .filter((c) => baseAddress.has(c.id))
  .map((c) => ({ ...c, baseAddress: ethers.getAddress(baseAddress.get(c.id).toLowerCase()) }))
  .filter((c) => !seen.has(c.baseAddress) && seen.add(c.baseAddress))
  .slice(0, TOP)
  .slice(0, LIMIT);
console.log(
  `CMC: ${raw.length} listings, ${candidates.length} over $${MIN_MCAP.toLocaleString()} market cap, scanned ${scanned} for Base contracts, ` +
    `${coins.length} Base assets selected (top ${TOP})`,
);

// t<SYMBOL>, made unique: stock test symbols, then earlier (higher-ranked) coins win the plain name.
const state0 = readState();
const taken = new Set((state0.stocks ?? []).map((s) => s.testSymbol.toLowerCase()));
taken.add((state0.cashToken?.symbol ?? 'tUSDC').toLowerCase()); // CMC's USDC must not look like the tUSDC cash token
const known = new Map((state0.cryptos ?? []).map((c) => [c.cmcId, c]));
for (const c of known.values()) taken.add(c.testSymbol.toLowerCase());
function testSymbolFor(c) {
  if (known.has(c.id)) return known.get(c.id).testSymbol;
  const clean = String(c.symbol).replace(/[^A-Za-z0-9.]/g, '').slice(0, 10) || `C${c.id}`;
  let s = `t${clean}`;
  if (taken.has(s.toLowerCase())) s = `t${clean}-${c.id}`;
  taken.add(s.toLowerCase());
  return s;
}

function entryFor(c, address, testSymbol) {
  const q = c.quote?.USD ?? {};
  return {
    kind: 'crypto',
    cmcId: c.id,
    symbol: c.symbol,
    testSymbol,
    name: c.name,
    slug: c.slug,
    address,
    mainnetAddress: c.baseAddress, // the real token on Base mainnet (WETH for ETH)
    decimals: DECIMALS,
    iconUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${c.id}.png`,
    cmcRank: c.cmc_rank ?? null,
    marketCapUsd: c.quote?.USD?.market_cap ?? null,
    priceUsd: q.price ?? null,
    priceSource: 'cmc',
    priceUpdatedAt: q.last_updated ?? null,
  };
}

function save(entries) {
  if (DRY) return;
  const state = readState(); // merge: never clobber keys owned by the other scripts
  const byId = new Map((state.cryptos ?? []).map((c) => [c.cmcId, c]));
  for (const e of entries) byId.set(e.cmcId, { ...byId.get(e.cmcId), ...e });
  state.cryptos = [...byId.values()].sort((a, b) => (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0));
  state.cryptosSyncedAt = new Date().toISOString();
  fs.writeFileSync(outPath, JSON.stringify(state, null, 2) + '\n');
}

// ---------------------------------------------------------------- chain
const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org', Number(CHAIN_ID), {
  batchMaxCount: 20,
  staticNetwork: true, // no eth_chainId before every call
});
// The public RPC allows ~25 req/s and answers over-limit requests with error -32007: back off and retry those.
const rawSend = provider._send.bind(provider);
provider._send = async (payload) => {
  for (let attempt = 0; ; attempt++) {
    const res = await rawSend(payload);
    const limited = res.some((r) => r.error?.code === -32007 || /request limit/i.test(r.error?.message ?? ''));
    if (!limited || attempt >= 8) return res;
    await new Promise((r) => setTimeout(r, 500 * 2 ** Math.min(attempt, 4)));
  }
};
const signer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const wallet = new ethers.NonceManager(signer);
const deployer = signer.address;
if ((await provider.getNetwork()).chainId !== CHAIN_ID) throw new Error('RPC is not Base Sepolia');
console.log(`Deployer ${deployer}  ${ethers.formatEther(await provider.getBalance(deployer))} ETH  exchange ${exchangeAddr}${DRY ? '  (dry run)' : ''}`);

const factory = new ethers.Contract(
  B20_FACTORY,
  [
    'function createB20(uint8 variant, bytes32 salt, bytes params, bytes[] initCalls) payable returns (address)',
    'function getB20Address(uint8 variant, address sender, bytes32 salt) view returns (address)',
    'function isB20Initialized(address token) view returns (bool)',
  ],
  wallet,
);
const b20 = new ethers.Interface([
  'function grantRole(bytes32 role, address account)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function updateSupplyCap(uint256 newSupplyCap)',
]);
const exchange = new ethers.Contract(
  exchangeAddr,
  [
    'function owner() view returns (address)',
    'function isListed(address) view returns (bool)',
    'function price(address) view returns (uint256)',
    'function setListed(address[] tokens, bool listed)',
    'function setPrices(address[] tokens, uint256[] prices)',
  ],
  wallet,
);

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mc = new ethers.Contract(
  MULTICALL3,
  ['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])'],
  provider,
);
async function multicall(calls) {
  const out = [];
  for (let i = 0; i < calls.length; i += 200) {
    const chunk = calls.slice(i, i + 200);
    const res = await mc.aggregate3(chunk.map((c) => ({ target: c.target, allowFailure: true, callData: c.iface.encodeFunctionData(c.fn, c.args) })));
    res.forEach((r, j) => out.push(r.success ? chunk[j].iface.decodeFunctionResult(chunk[j].fn, r.returnData)[0] : null));
  }
  return out;
}

// ---------------------------------------------------------------- plan
const salts = coins.map((c) => ethers.id(`${SALT_PREFIX}:${c.id}`));
const addrs = await multicall(salts.map((salt) => ({ target: B20_FACTORY, iface: factory.interface, fn: 'getB20Address', args: [0, deployer, salt] })));
const inited = await multicall(addrs.map((a) => ({ target: B20_FACTORY, iface: factory.interface, fn: 'isB20Initialized', args: [a] })));
const roles = await multicall(addrs.flatMap((a) => [MINT_ROLE, BURN_ROLE].map((role) => ({ target: a, iface: b20, fn: 'hasRole', args: [role, exchangeAddr] }))));
const plan = coins.map((c, i) => {
  const exists = Boolean(inited[i]);
  const missingRoles = exists ? [MINT_ROLE, BURN_ROLE].filter((_, k) => !roles[i * 2 + k]) : [];
  return { c, salt: salts[i], address: addrs[i], testSymbol: testSymbolFor(c), exists, missingRoles };
});
const toCreate = plan.filter((p) => !p.exists);
const toGrant = plan.flatMap((p) => p.missingRoles.map((role) => ({ ...p, role })));
console.log(`Existing ${plan.length - toCreate.length}, to create ${toCreate.length}, exchange grants needed ${toGrant.length}`);
if (DRY) {
  const m = (p) => `$${((p.c.quote.USD.market_cap || 0) / 1e6).toFixed(1)}M`;
  console.log(plan.map((p, i) => `  ${String(i + 1).padStart(3)}. ${p.testSymbol.padEnd(16)} ${m(p).padStart(10)} cap  ${p.c.baseAddress}  ${p.exists ? 'exists' : 'new'}`).join('\n'));
  process.exit(0);
}
save(plan.filter((p) => p.exists).map((p) => entryFor(p.c, p.address, p.testSymbol)));

// ---------------------------------------------------------------- create + grant
const enc = ethers.AbiCoder.defaultAbiCoder();
function createTx(p) {
  const params = enc.encode(
    ['tuple(uint8 version,string name,string symbol,address initialAdmin,uint8 decimals)'],
    [[1, `${p.c.name} (Test)`.slice(0, 64), p.testSymbol, deployer, DECIMALS]],
  );
  const initCalls = [
    b20.encodeFunctionData('updateSupplyCap', [MAX_SUPPLY_CAP]),
    ...[deployer, exchangeAddr].flatMap((a) => [b20.encodeFunctionData('grantRole', [MINT_ROLE, a]), b20.encodeFunctionData('grantRole', [BURN_ROLE, a])]),
  ];
  return factory.createB20(0, p.salt, params, initCalls, { gasLimit: 600_000 });
}

async function runChunked(items, label, send, onDone) {
  let ok = 0;
  for (let i = 0; i < items.length; i += CHUNK) {
    const chunk = items.slice(i, i + CHUNK);
    const sent = [];
    for (const it of chunk) {
      try {
        sent.push({ it, tx: await send(it) });
      } catch (e) {
        console.error(`  ✗ ${label} ${it.testSymbol}: ${e.shortMessage ?? e.message}`);
        wallet.reset(); // resync nonce after a failed send
      }
    }
    const done = [];
    for (const { it, tx } of sent) {
      const rc = await tx.wait().catch(() => null);
      if (rc?.status === 1) done.push(it);
      else console.error(`  ✗ ${label} ${it.testSymbol} failed ${tx.hash}`);
    }
    ok += done.length;
    onDone?.(done);
    console.log(`  ${label}: ${Math.min(i + CHUNK, items.length)}/${items.length} sent, ${ok} confirmed`);
  }
  return ok;
}

await runChunked(toCreate, 'create', createTx, (done) => save(done.map((p) => entryFor(p.c, p.address, p.testSymbol))));
if (toGrant.length) {
  await runChunked(toGrant, 'grant', (g) => new ethers.Contract(g.address, b20, wallet).grantRole(g.role, exchangeAddr, { gasLimit: 120_000 }));
}

// ---------------------------------------------------------------- list + seed prices (exchange owner only)
const cryptos = readState().cryptos ?? [];
let exchangeAdmin;
try {
  exchangeAdmin = await exchangeOwner(exchangeAddr, wallet, deployer); // direct, or via the AssetLister
} catch (e) {
  console.log(`\n${e.message}; ask the owner to setListed + seed prices for ${cryptos.length} tokens.`);
  process.exit(0);
}
const live = new Map(coins.map((c) => [c.id, c.quote.USD.price]));
const state = await multicall(
  cryptos.flatMap((c) => [
    { target: exchangeAddr, iface: exchange.interface, fn: 'isListed', args: [c.address] },
    { target: exchangeAddr, iface: exchange.interface, fn: 'price', args: [c.address] },
  ]),
);
const unlisted = cryptos.filter((_, i) => !state[i * 2]).map((c) => c.address);
const unpriced = cryptos.filter((c, i) => (state[i * 2 + 1] ?? 0n) === 0n && (live.get(c.cmcId) ?? c.priceUsd) >= MIN_PRICE_USD);
const toPrice8 = (n) => ethers.parseUnits(Number(n).toFixed(8), 8);
for (let i = 0; i < unpriced.length; i += LIST_BATCH) {
  const batch = unpriced.slice(i, i + LIST_BATCH);
  const tx = await exchange.setPrices(batch.map((c) => c.address), batch.map((c) => toPrice8(live.get(c.cmcId) ?? c.priceUsd)));
  await tx.wait();
  console.log(`  seed prices ${i + 1}-${i + batch.length}  ${tx.hash}`);
}
for (let i = 0; i < unlisted.length; i += LIST_BATCH) {
  const batch = unlisted.slice(i, i + LIST_BATCH);
  const tx = await exchangeAdmin.setListed(batch, true);
  await tx.wait();
  console.log(`  setListed ${i + 1}-${i + batch.length}  ${tx.hash}`);
}

console.log(`\nDone: ${cryptos.length} crypto tokens in ${path.relative(root, outPath)}  (${ethers.formatEther(await provider.getBalance(deployer))} ETH left)`);
console.log("Next: node scripts/verify-crypto-addresses.mjs  (cross-checks CMC Base addresses against CoinGecko)");
