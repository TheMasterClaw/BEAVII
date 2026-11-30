// Lets the web server list user-imported Base tokens without holding the deployer key. Signed by DEPLOYER_PRIVATE_KEY.
//
//   node scripts/deploy-lister.mjs --plan   show what would happen, send nothing
//   node scripts/deploy-lister.mjs          do it (re-runnable: finished steps are skipped)
//
//  1. Deploy AssetLister(exchange, agent, deployer): the agent key may only list tokens (capped per day).
//  2. Authorize the deployer as an exchange price agent (it loses the owner's implicit price power in step 3).
//  3. Transfer StockExchange ownership to the AssetLister. The deployer keeps every owner power through
//     lister.execute(...); the other scripts do that automatically (scripts/lib/exchange-owner.mjs).
//     Undo: lister.execute(exchange.transferOwnership(deployer)).
//  4. Record assetLister in src/config/deployments/base-sepolia.json.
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
if (!process.env.STOCK_AGENT_PRIVATE_KEY) throw new Error('STOCK_AGENT_PRIVATE_KEY missing: run scripts/setup-agent-key.mjs first');

const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org', 84532, { staticNetwork: true });
const deployerWallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const deployer = new ethers.NonceManager(deployerWallet);
const agent = new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY).address;
if (agent.toLowerCase() === deployerWallet.address.toLowerCase()) throw new Error('agent key equals the deployer key');

const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const patchState = (patch) => fs.writeFileSync(statePath, JSON.stringify({ ...readState(), ...patch }, null, 2) + '\n');
const state = readState();
if (!state.exchange?.address) throw new Error('exchange not in the deployment file');
const art = JSON.parse(fs.readFileSync(path.join(root, 'src/lib/abis/AssetLister.json'), 'utf8'));

const exchange = new ethers.Contract(
  state.exchange.address,
  [
    'function owner() view returns (address)',
    'function authorizedAgents(address) view returns (bool)',
    'function setAgentAuthorization(address, bool)',
    'function transferOwnership(address)',
  ],
  deployer,
);
async function send(label, makeTx) {
  if (PLAN) return console.log(`  · would ${label}`);
  const r = await (await makeTx()).wait();
  console.log(`  ✓ ${label}  ${r.hash}`);
}

console.log(`Deployer ${deployerWallet.address}  Agent ${agent}  Exchange ${state.exchange.address}${PLAN ? '  (plan)' : ''}`);
let lister = state.assetLister?.address;
if (lister && (await provider.getCode(lister)) === '0x') lister = undefined;
if (!lister) {
  if (PLAN) console.log('  · would deploy AssetLister');
  else {
    const c = await new ethers.ContractFactory(art.abi, art.bytecode, deployer).deploy(state.exchange.address, agent, deployerWallet.address);
    await c.waitForDeployment();
    lister = await c.getAddress();
    patchState({ assetLister: { address: lister, deployTx: c.deploymentTransaction()?.hash } });
    console.log(`  ✓ AssetLister ${lister}`);
  }
} else console.log(`  = AssetLister ${lister}`);

const owner = (await exchange.owner()).toLowerCase();
if (owner === deployerWallet.address.toLowerCase()) {
  if (!(await exchange.authorizedAgents(deployerWallet.address))) await send('exchange: authorize the deployer as a price agent', () => exchange.setAgentAuthorization(deployerWallet.address, true));
  await send(`exchange: transfer ownership to AssetLister ${lister ?? '(new)'}`, () => exchange.transferOwnership(lister));
} else if (lister && owner === lister.toLowerCase()) console.log('  = exchange already owned by the AssetLister');
else throw new Error(`exchange owner is ${owner}, not the deployer or the AssetLister`);

console.log(PLAN ? '\nPlan only; nothing sent.' : `\nDone. The agent key can now list imported tokens through ${lister}.`);
