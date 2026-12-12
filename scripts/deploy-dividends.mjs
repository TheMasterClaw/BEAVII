// Deploys the DividendOracle (mirrors underlying-stock dividends for ITFs on the Distribute policy) and points the
// current ETFFactory at it. ITFs read the oracle from their factory, so only ITFs made by a factory that has
// `setDividendOracle` (the one from scripts/migrate-factory.mjs after the dividends change) get dividend support.
//
//   node scripts/migrate-factory.mjs        first, if the live factory predates dividends
//   node scripts/deploy-dividends.mjs       deploy the oracle (skipped if already deployed) and wire it to the factory
//   node scripts/deploy-dividends.mjs --plan  show what would happen, send nothing
//
// The protocol agent (STOCK_AGENT_PRIVATE_KEY's address, else the factory's defaultAgent) may post dividends.
// Signed by DEPLOYER_PRIVATE_KEY (factory owner). Run locally only.
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const statePath = path.join(root, 'src/config/deployments/base-sepolia.json');
for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
const plan = process.argv.includes('--plan');
const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org');
if ((await provider.getNetwork()).chainId !== 84532n) throw new Error('RPC is not Base Sepolia');
const wallet = new ethers.NonceManager(new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider));
const deployer = await wallet.getAddress();
const art = (n) => JSON.parse(fs.readFileSync(path.join(root, `src/lib/abis/${n}.json`), 'utf8'));
const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const patchState = (patch) => fs.writeFileSync(statePath, JSON.stringify({ ...readState(), ...patch }, null, 2) + '\n');

const state = readState();
const factory = new ethers.Contract(state.factory.address, art('ETFFactory').abi, wallet);
const supports = await factory.dividendOracle().then(() => true, () => false);
if (!supports) {
  console.error(`The live factory ${state.factory.address} predates dividends. Run node scripts/migrate-factory.mjs first.`);
  process.exit(1);
}
const agent = process.env.STOCK_AGENT_PRIVATE_KEY ? new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY).address : await factory.defaultAgent();

let oracle = state.dividendOracle?.address;
console.log(`deployer ${deployer}\nfactory  ${state.factory.address}\nagent    ${agent}\noracle   ${oracle ?? '(new)'}`);
if (plan) {
  console.log(oracle ? '  would skip the oracle deploy' : '  would deploy DividendOracle(exchange, agent, deployer)');
  console.log(`  would call factory.setDividendOracle(${oracle ?? '<new oracle>'}) unless already set`);
  process.exit(0);
}
if (!oracle) {
  const a = art('DividendOracle');
  const c = await new ethers.ContractFactory(a.abi, a.bytecode, wallet).deploy(state.exchange.address, agent, deployer);
  await c.waitForDeployment();
  const receipt = await c.deploymentTransaction().wait();
  oracle = c.target;
  patchState({ dividendOracle: { address: oracle, deployBlock: receipt.blockNumber } });
  console.log(`  ✓ DividendOracle ${oracle}`);
}
if ((await factory.dividendOracle()).toLowerCase() !== oracle.toLowerCase()) {
  const r = await (await factory.setDividendOracle(oracle)).wait();
  console.log(`  ✓ factory.setDividendOracle  ${r.hash}`);
} else {
  console.log('  factory already points at the oracle');
}
