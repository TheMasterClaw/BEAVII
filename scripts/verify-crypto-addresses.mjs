// Cross-checks the CoinMarketCap Base addresses in cryptos[] against CoinGecko (scripts/lib/verify-base-addresses.mjs):
// corrects wrong ones and records `addressCheck: verified | corrected | unverified` on every entry.
// Offchain only: mainnetAddress is used for import de-duplication and links. Prices are unaffected.
//
// Usage: node scripts/verify-crypto-addresses.mjs [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { verifyBaseAddresses } from './lib/verify-base-addresses.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const statePath = path.join(root, 'src/config/deployments/base-sepolia.json');
const DRY = process.argv.includes('--dry-run');

const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const { results } = await verifyBaseAddresses(state.cryptos ?? []);
for (const r of results.filter((r) => r.status === 'corrected')) console.log(`  fix ${r.c.testSymbol.padEnd(14)} ${r.c.mainnetAddress} -> ${r.to}`);
console.log(`  unverified: ${results.filter((r) => r.status === 'unverified').map((r) => r.c.testSymbol).join(', ')}`);
if (DRY) process.exit(0);

const fresh = JSON.parse(fs.readFileSync(statePath, 'utf8')); // re-read: other scripts may have written meanwhile
const byId = new Map(results.map((r) => [r.c.cmcId, r]));
for (const c of fresh.cryptos ?? []) {
  const r = byId.get(c.cmcId);
  if (!r) continue;
  if (r.status === 'corrected' && c.mainnetAddress === r.c.mainnetAddress) {
    c.cmcMainnetAddress = c.mainnetAddress;
    c.mainnetAddress = ethers.getAddress(r.to);
  }
  c.addressCheck = r.status;
}
fs.writeFileSync(statePath, JSON.stringify(fresh, null, 2) + '\n');
console.log(`Updated ${path.relative(root, statePath)}`);
