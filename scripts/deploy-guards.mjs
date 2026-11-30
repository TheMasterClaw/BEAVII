// Puts the protocol agent key behind onchain limits (red-team finding 3). Signed by DEPLOYER_PRIVATE_KEY; run locally.
//
//   node scripts/deploy-guards.mjs --plan   show what would happen, send nothing
//   node scripts/deploy-guards.mjs          do it (re-runnable: finished steps are skipped)
//
//  1. Deploy PriceGuard (±25% per day per token around an anchor) and StockFaucet (per-address cooldown, daily cap,
//     stock drip sized from the exchange price), both with the agent key as their agent.
//  2. Authorize the guard as a price agent on the StockExchange, then de-authorize the agent key there, so every
//     price update goes through the guard's band.
//  3. Grant StockFaucet MINT_ROLE on tUSDC and every stock token, then revoke the agent key's MINT_ROLE.
//  4. Record priceGuard / faucet in src/config/deployments/base-sepolia.json; the app switches over on its next deploy.
//
// Existing ETFs keep working: the exchange, its roles and every vault are unchanged.
// Large legitimate moves (splits): push them as the exchange owner (deployer) with exchange.setPrices, then
// priceGuard.resetAnchors([...tokens]).
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const envPath = path.join(root, '.env.local');
const statePath = path.join(root, 'src/config/deployments/base-sepolia.json');
const PLAN = process.argv.includes('--plan');
const CHUNK = 5; // the public Base Sepolia RPC allows ~25 requests/s
const MINT_ROLE = ethers.id('MINT_ROLE');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function withRetry(fn, tries = 5) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !/request limit|rate limit|429|timeout/i.test(JSON.stringify(e.info ?? e.message))) throw e;
      await sleep(1000 * i);
    }
  }
}

for (const line of fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error('DEPLOYER_PRIVATE_KEY missing from .env.local');
if (!process.env.STOCK_AGENT_PRIVATE_KEY) throw new Error('STOCK_AGENT_PRIVATE_KEY missing: run scripts/setup-agent-key.mjs first');

const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org');
if ((await provider.getNetwork()).chainId !== 84532n) throw new Error('RPC is not Base Sepolia');
const deployerWallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const deployer = new ethers.NonceManager(deployerWallet);
const agent = new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY).address;
if (agent.toLowerCase() === deployerWallet.address.toLowerCase()) throw new Error('agent key equals the deployer key');

const art = (n) => JSON.parse(fs.readFileSync(path.join(root, `src/lib/abis/${n}.json`), 'utf8'));
const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const patchState = (patch) => fs.writeFileSync(statePath, JSON.stringify({ ...readState(), ...patch }, null, 2) + '\n');
const state = readState();
if (!state.exchange?.address || !state.cashToken?.address) throw new Error('exchange / tUSDC not in the deployment file');

const exchange = new ethers.Contract(
  state.exchange.address,
  ['function owner() view returns (address)', 'function authorizedAgents(address) view returns (bool)', 'function setAgentAuthorization(address, bool)'],
  deployer,
);
if ((await exchange.owner()).toLowerCase() !== deployerWallet.address.toLowerCase()) throw new Error('deployer does not own the exchange');
const tokens = [state.cashToken, ...(state.stocks ?? [])].filter((t) => t?.address);
const roleAbi = [
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function grantRole(bytes32 role, address account)',
  'function revokeRole(bytes32 role, address account)',
];

console.log(`Deployer ${deployerWallet.address}  Agent ${agent}  ${tokens.length} tokens${PLAN ? '  (plan only)' : ''}`);
const step = (msg) => console.log(`${PLAN ? '  → would' : '  ✓'} ${msg}`);
async function send(label, txPromise) {
  if (PLAN) return step(label);
  const r = await (await txPromise).wait();
  console.log(`  ✓ ${label}  ${r.hash}`);
}

async function deployOnce(key, name, args) {
  if (state[key]?.address) {
    console.log(`  = ${name} ${state[key].address}`);
    return state[key].address;
  }
  if (PLAN) {
    step(`deploy ${name}`);
    return null;
  }
  const a = art(name);
  const c = await new ethers.ContractFactory(a.abi, a.bytecode, deployer).deploy(...args);
  await c.waitForDeployment();
  patchState({ [key]: { address: c.target } });
  console.log(`  ✓ ${name} ${c.target}`);
  return c.target;
}

/** Grant or revoke `role` for `account` on every token where it isn't already in the wanted state. */
async function setRoleEverywhere(fn, account, want) {
  const pending = [];
  for (const t of tokens) {
    const has = await withRetry(() => new ethers.Contract(t.address, roleAbi, provider).hasRole(MINT_ROLE, account));
    if (has !== want) pending.push(t);
  }
  console.log(`  ${fn} MINT_ROLE ${account}: ${pending.length}/${tokens.length} tokens to change`);
  if (PLAN || !pending.length) return;
  for (let i = 0; i < pending.length; i += CHUNK) {
    const batch = pending.slice(i, i + CHUNK);
    let nonce = await withRetry(() => deployerWallet.getNonce('pending'));
    const txs = [];
    for (const t of batch) {
      const n = nonce++;
      const c = new ethers.Contract(t.address, roleAbi, deployerWallet);
      txs.push(await withRetry(() => c[fn](MINT_ROLE, account, { gasLimit: 120_000, nonce: n })));
    }
    await Promise.all(txs.map((tx) => withRetry(() => tx.wait())));
    console.log(`  ✓ ${fn} ${i + 1}-${i + batch.length}`);
    await sleep(400);
  }
}

// 1. contracts
const guard = await deployOnce('priceGuard', 'PriceGuard', [state.exchange.address, agent, deployerWallet.address]);
const faucet = await deployOnce('faucet', 'StockFaucet', [state.exchange.address, agent, deployerWallet.address]);

// 2. prices go through the guard (authorize it before removing the agent key, so syncs never have no path)
if (guard && !(await exchange.authorizedAgents(guard))) await send('exchange: authorize PriceGuard', exchange.setAgentAuthorization(guard, true));
else if (guard) console.log('  = exchange: PriceGuard authorized');
if (await exchange.authorizedAgents(agent)) {
  if (guard || PLAN) await send('exchange: de-authorize the agent key (it now prices through the guard)', exchange.setAgentAuthorization(agent, false));
} else console.log('  = exchange: agent key not a price agent');

// 3. minting goes through the faucet (grant before revoking, so the faucet never has no path)
if (faucet) await setRoleEverywhere('grantRole', faucet, true);
else step('grant StockFaucet MINT_ROLE on every token');
if (faucet || PLAN) {
  // Probe one revoke first: if B-20 doesn't expose revokeRole the way we expect, stop before sending anything.
  const probe = tokens[0];
  if (await new ethers.Contract(probe.address, roleAbi, provider).hasRole(MINT_ROLE, agent)) {
    await new ethers.Contract(probe.address, roleAbi, deployer).revokeRole.staticCall(MINT_ROLE, agent);
  }
  await setRoleEverywhere('revokeRole', agent, false);
}

console.log(
  PLAN
    ? '\nPlan only. Run without --plan to send.'
    : '\nDone. Redeploy the app so it picks up priceGuard/faucet from the deployment file. The vault fee-expiry fix ships\nseparately with `node scripts/migrate-factory.mjs` (new ETFs only; existing vaults are immutable clones).',
);
