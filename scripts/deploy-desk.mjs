// Deploys StockDesk, where users buy and sell the test stock tokens for tUSDC at the exchange's onchain price.
// Signed by DEPLOYER_PRIVATE_KEY; run locally.
//
//   node scripts/deploy-desk.mjs --plan   show what would happen, send nothing
//   node scripts/deploy-desk.mjs          do it (re-runnable: finished steps are skipped)
//
//  1. Deploy StockDesk(exchange, treasury, DESK_FEE_BPS, deployer). The fee (default 10 = 0.10%, at most 100) is
//     paid in tUSDC to PROTOCOL_TREASURY_ADDRESS, else the ITF factory's treasury, else the deployer.
//     Run `npm run contracts:compile` first.
//  2. Register the desk as a vault on the StockExchange so it can mint and burn listed tokens and tUSDC. Sent to the
//     exchange directly when the deployer owns it, or through AssetLister.execute when the lister does.
//  3. Record `desk` in src/config/deployments/base-sepolia.json; the app picks it up on its next build.
//
// The exchange can't unregister a vault, so to stop trading, pause the desk: desk.pause() from the deployer.
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const envPath = path.join(root, '.env.local');
const statePath = path.join(root, 'src/config/deployments/base-sepolia.json');
const PLAN = process.argv.includes('--plan');

for (const line of fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error('DEPLOYER_PRIVATE_KEY missing from .env.local');
const FEE_BPS = BigInt(process.env.DESK_FEE_BPS ?? '10');

const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org');
if ((await provider.getNetwork()).chainId !== 84532n) throw new Error('RPC is not Base Sepolia');
const deployerWallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const deployer = new ethers.NonceManager(deployerWallet);
const me = deployerWallet.address;

const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const patchState = (patch) => fs.writeFileSync(statePath, JSON.stringify({ ...readState(), ...patch }, null, 2) + '\n');
const state = readState();
if (!state.exchange?.address || !state.cashToken?.address) throw new Error('exchange / tUSDC not in the deployment file');
const treasury = process.env.PROTOCOL_TREASURY_ADDRESS || state.factory?.treasury || me;

const artifactPath = path.join(root, 'src/lib/abis/StockDesk.json');
if (!fs.existsSync(artifactPath)) throw new Error('src/lib/abis/StockDesk.json missing: run `npm run contracts:compile`');
const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));

const exchangeAbi = ['function owner() view returns (address)', 'function isVault(address) view returns (bool)', 'function registerVault(address)'];
const exchange = new ethers.Contract(state.exchange.address, exchangeAbi, deployer);

console.log(`Deployer ${me}  Treasury ${treasury}  Fee ${FEE_BPS} bps${PLAN ? '  (plan only)' : ''}`);
const step = (msg) => console.log(`  → would ${msg}`);
async function send(label, fn) {
  if (PLAN) return step(label);
  const r = await (await fn()).wait();
  console.log(`  ✓ ${label}  ${r.hash}`);
}

// 1. contract
let address = state.desk?.address;
if (address && (await provider.getCode(address)) !== '0x') {
  console.log(`  = StockDesk ${address}`);
} else if (PLAN) {
  step('deploy StockDesk');
  address = null;
} else {
  const c = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, deployer).deploy(state.exchange.address, treasury, FEE_BPS, me);
  await c.waitForDeployment();
  address = c.target;
  const deployBlock = (await c.deploymentTransaction().wait()).blockNumber;
  patchState({ desk: { address, treasury, feeBps: Number(FEE_BPS), deployTx: c.deploymentTransaction().hash, deployBlock } });
  console.log(`  ✓ StockDesk ${address}`);
}

// 2. let it issue and retire tokens
if (address && (await exchange.isVault(address))) {
  console.log('  = desk registered on the exchange');
} else {
  const owner = (await exchange.owner()).toLowerCase();
  if (owner === me.toLowerCase()) {
    await send('register the desk on the exchange', () => exchange.registerVault(address));
  } else if (state.assetLister?.address && owner === state.assetLister.address.toLowerCase()) {
    const lister = new ethers.Contract(state.assetLister.address, ['function execute(bytes) returns (bytes)'], deployer);
    await send('register the desk on the exchange via AssetLister', () =>
      lister.execute(new ethers.Interface(exchangeAbi).encodeFunctionData('registerVault', [address])),
    );
  } else {
    throw new Error(`exchange owner ${owner} is neither the deployer nor the AssetLister; register ${address} by hand`);
  }
}

console.log(PLAN ? '\nPlan only. Run without --plan to send.' : `\nDone. Desk ${state.explorer}/address/${address}\nRedeploy the app so it reads \`desk\` from the deployment file.`);
