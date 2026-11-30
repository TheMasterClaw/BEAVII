/** Return leftover ETH from throwaway test wallets (tests/.artifacts/owner-*.json) to the deployer. */
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { ARTIFACTS, rpc } from './helpers';

const to = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY!).address;
for (const f of fs.existsSync(ARTIFACTS) ? fs.readdirSync(ARTIFACTS).filter((f) => f.startsWith('owner-')) : []) {
  const { privateKey } = JSON.parse(fs.readFileSync(path.join(ARTIFACTS, f), 'utf8'));
  const w = new ethers.Wallet(privateKey, rpc());
  const bal = await rpc().getBalance(w.address);
  const reserve = ethers.parseEther('0.00002'); // L2 gas + Base L1 data fee
  if (bal <= reserve) { console.log(`${w.address}: ${ethers.formatEther(bal)} ETH, nothing to return`); continue; }
  const tx = await w.sendTransaction({ to, value: bal - reserve });
  await tx.wait();
  console.log(`${w.address}: returned ${ethers.formatEther(bal - reserve)} ETH (${tx.hash})`);
}
