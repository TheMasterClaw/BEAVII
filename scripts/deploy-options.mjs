// Deploys StockOptions, the fractional calls/puts pool, to Base Sepolia. Signed by DEPLOYER_PRIVATE_KEY; run locally.
//
//   node scripts/deploy-options.mjs --plan   show what would happen, send nothing
//   node scripts/deploy-options.mjs          do it (re-runnable: finished steps are skipped)
//
//  1. Deploy StockOptions(tUSDC, StockExchange price feed, treasury, agent, deployer). Platform fees on every trade
//     and exercise go to the treasury: PROTOCOL_TREASURY_ADDRESS, else the ITF factory's treasury, else the deployer. Run `npm run contracts:compile` first.
//  2. Make the NAV-priced stocks optionable with a starting implied vol each (the agent can change vols later with
//     POST /api/stocks/agent {"action":"set-vols","vols":{"TSLAc":0.6}}).
//  3. Seed the writing pool with SEED_USDC tUSDC (default 100000) from the deployer: minted if the deployer still has
//     MINT_ROLE on tUSDC, otherwise taken from its balance; skipped with a note if neither works.
//  4. Deploy OptionsBook(tUSDC, exchange, treasury, deployer), the peer-to-peer order book where users write covered
//     calls / cash-secured puts and trade with each other, and list the same stocks on it.
//  5. Record `options` / `optionsBook` in src/config/deployments/base-sepolia.json; the app picks it up on its next build.
//
// Nothing existing changes: the exchange, vaults and roles are untouched. The pool only reads exchange prices.
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const envPath = path.join(root, '.env.local');
const statePath = path.join(root, 'src/config/deployments/base-sepolia.json');
const PLAN = process.argv.includes('--plan');
const MINT_ROLE = ethers.id('MINT_ROLE');

// Keep in sync with DEFAULT_VOLS in src/lib/options-math.ts.
const DEFAULT_VOLS = {
  AAPLc: 0.28, MSFTc: 0.26, NVDAc: 0.5, GOOGLc: 0.32, AMZNc: 0.34, METAc: 0.4, TSLAc: 0.6,
  ANTc: 0.55, CRCLc: 0.9, SNDKc: 0.7, MSTRc: 0.8, INTCc: 0.5, SPCXc: 0.6,
};

for (const line of fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error('DEPLOYER_PRIVATE_KEY missing from .env.local');
const SEED = BigInt(process.env.SEED_USDC || '100000');

const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org');
if ((await provider.getNetwork()).chainId !== 84532n) throw new Error('RPC is not Base Sepolia');
const deployerWallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const deployer = new ethers.NonceManager(deployerWallet);
const me = deployerWallet.address;

const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const patchState = (patch) => fs.writeFileSync(statePath, JSON.stringify({ ...readState(), ...patch }, null, 2) + '\n');
const state = readState();
if (!state.exchange?.address || !state.cashToken?.address) throw new Error('exchange / tUSDC not in the deployment file');
// Platform fees go to the same treasury as the ITF protocol fee unless PROTOCOL_TREASURY_ADDRESS says otherwise.
const treasury = process.env.PROTOCOL_TREASURY_ADDRESS || state.factory?.treasury || me;
const agent = process.env.STOCK_AGENT_PRIVATE_KEY ? new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY).address : state.agentWallet || me;

const artifactPath = path.join(root, 'src/lib/abis/StockOptions.json');
if (!fs.existsSync(artifactPath)) throw new Error('src/lib/abis/StockOptions.json missing: run `npm run contracts:compile`');
const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));

const underlyings = (state.stocks ?? []).filter((s) => s.address && DEFAULT_VOLS[s.symbol] != null);
console.log(`Deployer ${me}  Agent ${agent}  Treasury ${treasury}  ${underlyings.length} optionable stocks${PLAN ? '  (plan only)' : ''}`);
const step = (msg) => console.log(`  → would ${msg}`);
/** `fn` returns the tx promise; it is only called when not in plan mode. */
async function send(label, fn) {
  if (PLAN) return step(label);
  const r = await (await fn()).wait();
  console.log(`  ✓ ${label}  ${r.hash}`);
}

// 1. contract
let address = state.options?.address;
if (address && (await provider.getCode(address)) !== '0x') {
  console.log(`  = StockOptions ${address}`);
} else if (PLAN) {
  step('deploy StockOptions');
  address = null;
} else {
  const c = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, deployer).deploy(
    state.cashToken.address,
    state.exchange.address,
    treasury,
    agent,
    me,
  );
  await c.waitForDeployment();
  address = c.target;
  const deployBlock = (await c.deploymentTransaction().wait()).blockNumber;
  patchState({ options: { address, treasury, underlyings: [], deployTx: c.deploymentTransaction().hash, deployBlock } });
  console.log(`  ✓ StockOptions ${address}`);
}
const options = address ? new ethers.Contract(address, artifact.abi, deployer) : null;

// 2. vols
const toSet = [];
for (const s of underlyings) {
  const cur = options ? await options.volatility(s.address) : 0n;
  if (cur === 0n) toSet.push(s);
}
if (toSet.length) {
  await send(
    `set vols for ${toSet.map((s) => s.symbol).join(', ')}`,
    () => options.setVolatilities(toSet.map((s) => s.address), toSet.map((s) => ethers.parseUnits(String(DEFAULT_VOLS[s.symbol]), 18))),
  );
} else console.log('  = vols set');
if (!PLAN) patchState({ options: { ...readState().options, underlyings: underlyings.map((s) => s.symbol) } });

// 3. seed liquidity
const cash = new ethers.Contract(
  state.cashToken.address,
  [
    'function balanceOf(address) view returns (uint256)',
    'function hasRole(bytes32, address) view returns (bool)',
    'function mint(address, uint256)',
    'function approve(address, uint256) returns (bool)',
  ],
  deployer,
);
const seedUnits = SEED * 10n ** BigInt(state.cashToken.decimals);
const existing = options ? await options.totalLpShares() : 0n;
if (SEED === 0n) console.log('  = SEED_USDC=0, no seed');
else if (existing > 0n) console.log('  = pool already has liquidity');
else {
  let bal = await cash.balanceOf(me);
  if (bal < seedUnits && (await cash.hasRole(MINT_ROLE, me))) {
    await send(`mint ${SEED} tUSDC to the deployer`, () => cash.mint(me, seedUnits - bal));
    bal = seedUnits;
  }
  if (bal < seedUnits && !PLAN) {
    console.log(`  ! deployer has ${ethers.formatUnits(bal, state.cashToken.decimals)} tUSDC and no MINT_ROLE; seed skipped.`);
    console.log('    Add liquidity from the Options page instead (any wallet can be an LP).');
  } else {
    await send(`approve ${SEED} tUSDC`, () => cash.approve(address, seedUnits));
    await send(`addLiquidity ${SEED} tUSDC`, () => options.addLiquidity(seedUnits, 0n));
  }
}

// 4. order book: peer-to-peer writing (covered calls, cash-secured puts) and limit orders
const bookArtifactPath = path.join(root, 'src/lib/abis/OptionsBook.json');
if (!fs.existsSync(bookArtifactPath)) throw new Error('src/lib/abis/OptionsBook.json missing: run `npm run contracts:compile`');
const bookArtifact = JSON.parse(fs.readFileSync(bookArtifactPath, 'utf8'));
let bookAddress = readState().optionsBook?.address;
if (bookAddress && (await provider.getCode(bookAddress)) !== '0x') {
  console.log(`  = OptionsBook ${bookAddress}`);
} else if (PLAN) {
  step('deploy OptionsBook');
  bookAddress = null;
} else {
  const c = await new ethers.ContractFactory(bookArtifact.abi, bookArtifact.bytecode, deployer).deploy(
    state.cashToken.address,
    state.exchange.address,
    treasury,
    me,
  );
  await c.waitForDeployment();
  bookAddress = c.target;
  const deployBlock = (await c.deploymentTransaction().wait()).blockNumber;
  patchState({ optionsBook: { address: bookAddress, treasury, deployTx: c.deploymentTransaction().hash, deployBlock } });
  console.log(`  ✓ OptionsBook ${bookAddress}`);
}
const book = bookAddress ? new ethers.Contract(bookAddress, bookArtifact.abi, deployer) : null;
const unlisted = [];
for (const s of underlyings) if (!book || Number(await book.underlyingDecimals(s.address)) === 0) unlisted.push(s);
if (unlisted.length) await send(`book: list ${unlisted.map((s) => s.symbol).join(', ')}`, () => book.setListed(unlisted.map((s) => s.address), true));
else console.log('  = book: stocks listed');

console.log(PLAN ? '\nPlan only. Run without --plan to send.' : `\nDone. Options pool ${state.explorer}/address/${address}\nRedeploy the app so it reads \`options\` from the deployment file.`);
