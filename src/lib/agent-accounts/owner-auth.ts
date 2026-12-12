/** Server-only: verify that a request was signed by the owner's wallet (EOA or smart account, deployed or not). */
import { createHash } from 'node:crypto';
import { ethers } from 'ethers';
import { createPublicClient, custom, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';
import { getBaseSepoliaProvider } from '@/lib/stock-vault';
import { agentStore } from './store';
import { ownerMessage, type OwnerAction } from './owner-message';

const MAX_AGE_MS = 10 * 60 * 1000;

// viem over the app's failover provider: verifyMessage checks ERC-1271 and ERC-6492 in one eth_call.
let chainClient: ReturnType<typeof makeChainClient> | null = null;
function makeChainClient() {
  const provider = getBaseSepoliaProvider();
  return createPublicClient({
    chain: baseSepolia,
    transport: custom({ request: ({ method, params }) => provider.send(method, (params ?? []) as unknown[]) }),
  });
}

export class OwnerAuthError extends Error {}

export async function verifyOwner(p: {
  action: OwnerAction;
  owner: string;
  agent: string;
  details?: Record<string, unknown>;
  issuedAt: string;
  signature: string;
}) {
  if (!ethers.isAddress(p.owner)) throw new OwnerAuthError('owner must be a 0x address');
  if (typeof p.signature !== 'string' || !p.signature.startsWith('0x')) throw new OwnerAuthError('signature required');
  const issued = Date.parse(p.issuedAt);
  if (!Number.isFinite(issued) || Date.now() - issued > MAX_AGE_MS || issued - Date.now() > 60_000) {
    throw new OwnerAuthError('signature expired, sign again');
  }
  const message = ownerMessage(p);
  if (!(await signedBy(p.owner, message, p.signature))) throw new OwnerAuthError('signature does not match owner');
  // Each signed request works once. Key on the signed message, not the signature bytes: one ECDSA signature has
  // several valid encodings (v=27/28 vs 0/1, 64-byte EIP-2098), each of which would otherwise get a fresh replay id.
  const id = createHash('sha256').update(message).digest('hex');
  if (!(await agentStore().claimOnce(`sig:${id}`, Math.ceil(MAX_AGE_MS / 1000) + 120))) throw new OwnerAuthError('signature already used');
}

/**
 * True if `signature` over `message` comes from `owner`: an EOA, a deployed smart account (ERC-1271), or a smart
 * account not deployed yet (ERC-6492). Reown email/social logins are smart accounts that stay undeployed until their
 * first transaction, so a new user's first signature is the 6492 kind.
 */
export async function signedBy(owner: string, message: string, signature: string) {
  try {
    if (ethers.verifyMessage(message, signature).toLowerCase() === owner.toLowerCase()) return true;
  } catch {
    // not a plain EOA signature; ask the chain below
  }
  try {
    chainClient ??= makeChainClient();
    return await chainClient.verifyMessage({ address: ethers.getAddress(owner) as Hex, message, signature: signature as Hex });
  } catch {
    return false;
  }
}
