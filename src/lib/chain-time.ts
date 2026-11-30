/**
 * Block <-> time on Base Sepolia. Block time is not a constant to hard-code: Base Sepolia runs 0.2s blocks now
 * (it was 2s), so an old fixed BLOCK_TIME put "one point per day" backfills 10x too close to the head.
 * Lookups measure the chain instead: a secant search converges in 2-3 getBlock calls even across a block-time change.
 */
import type { ethers } from 'ethers';
import { getBaseSepoliaProvider } from '@/lib/stock-vault';

type BlockLite = { number: number; timestamp: number };

async function getBlock(provider: ethers.Provider, tag: number | 'latest'): Promise<BlockLite> {
  const b = await provider.getBlock(tag);
  if (!b) throw new Error(`chain-time: block ${tag} not found`);
  return { number: b.number, timestamp: b.timestamp };
}

/** Seconds per block averaged over the last `span` blocks. */
export async function measureBlockTime(span = 100_000, provider: ethers.Provider = getBaseSepoliaProvider(), head?: BlockLite) {
  const h = head ?? (await getBlock(provider, 'latest'));
  const ref = await getBlock(provider, Math.max(0, h.number - span));
  return h.number === ref.number ? 2 : (h.timestamp - ref.timestamp) / (h.number - ref.number);
}

/**
 * The last block at or before unix time `t` (within a couple of blocks). Returns 0 if `t` predates the chain.
 * In a loop over descending times, pass the previous result as `anchor` (any known block after `t`) and the
 * block time as `spb`: each lookup then costs about one request.
 */
export async function blockAtTime(
  t: number,
  { provider = getBaseSepoliaProvider(), anchor, spb: spbHint }: { provider?: ethers.Provider; anchor?: BlockLite; spb?: number } = {},
): Promise<number> {
  let hi = anchor ?? (await getBlock(provider, 'latest'));
  if (t >= hi.timestamp) return hi.number;
  let spb = spbHint ?? (await measureBlockTime(100_000, provider, hi));
  let guess = Math.max(0, hi.number - Math.ceil((hi.timestamp - t) / spb));
  for (let i = 0; i < 6; i++) {
    const b = await getBlock(provider, guess);
    const off = b.timestamp - t;
    if (off <= 0 && off > -spb * 2) return guess; // at or just before t: good enough at this resolution
    // Re-estimate the local block time from this sample and the nearer bound, then step.
    if (b.number !== hi.number) spb = Math.max(0.01, (hi.timestamp - b.timestamp) / (hi.number - b.number));
    if (off > 0) hi = b;
    const next = Math.max(0, b.number - Math.ceil(off / spb));
    if (next === guess) return Math.max(0, guess - (off > 0 ? 1 : 0));
    guess = next;
  }
  return guess;
}
