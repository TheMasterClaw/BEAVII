/**
 * Server-only Coinbase Developer Platform client (https://portal.cdp.coinbase.com).
 *
 * Needs CDP_API_KEY_ID + CDP_API_KEY_SECRET (a Secret API Key). Without them every helper here reports "not
 * configured" and callers keep their non-CDP path, so local dev works with no CDP account.
 *
 * Faucet (Base Sepolia): 0.0001 ETH or 1 USDC per claim. Limits are a rolling 24h window of 0.1 ETH / 10 USDC,
 * applied per CDP account AND per receiving address. A limit hit answers HTTP 429.
 */
import type { CdpClient } from '@coinbase/cdp-sdk';
import { getBaseSepoliaProvider } from '@/lib/stock-vault';

export const CDP_FAUCET_ETH_PER_CLAIM = BigInt(100_000_000_000_000); // 0.0001 ETH
/** Most claims one top-up may make, so one agent can't burn the account-wide 0.1 ETH/day in a few calls. */
const MAX_CLAIMS_PER_TOP_UP = 5;

export const cdpConfigured = () => Boolean(process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET);
/** CDP faucet top-ups for agent gas. On when CDP is configured, unless CDP_FAUCET=off. */
export const cdpFaucetEnabled = () => cdpConfigured() && process.env.CDP_FAUCET !== 'off';

let client: Promise<CdpClient> | null = null;
export function getCdp(): Promise<CdpClient> {
  if (typeof window !== 'undefined') throw new Error('getCdp is server-only');
  if (!cdpConfigured()) throw new Error('CDP is not configured: set CDP_API_KEY_ID and CDP_API_KEY_SECRET');
  // Imported lazily so routes that never touch CDP don't load the SDK.
  client ??= import('@coinbase/cdp-sdk').then(({ CdpClient }) => new CdpClient()).catch((e) => {
    client = null;
    throw e;
  });
  return client;
}

/** True when CDP refused because a faucet limit was reached (as opposed to an outage or a bad key). */
export function isCdpFaucetLimit(e: unknown) {
  const err = e as { statusCode?: number; status?: number; errorType?: string; message?: string };
  return err?.statusCode === 429 || err?.status === 429 || err?.errorType === 'faucet_limit_exceeded' || /faucet limit/i.test(err?.message ?? '');
}

/**
 * Claim enough Base Sepolia ETH from the CDP faucet to give `address` at least `need` wei more (at most
 * MAX_CLAIMS_PER_TOP_UP claims), and wait until it lands. Returns the last claim's transaction hash.
 * Throws if no claim succeeded; a partial top-up (some claims refused) still counts as success.
 */
export async function cdpFaucetEth(address: string, need: bigint): Promise<string> {
  const cdp = await getCdp();
  const wanted = need <= BigInt(0) ? 1 : Number((need + CDP_FAUCET_ETH_PER_CLAIM - BigInt(1)) / CDP_FAUCET_ETH_PER_CLAIM);
  const claims = Math.min(MAX_CLAIMS_PER_TOP_UP, Math.max(1, wanted));
  const results = await Promise.allSettled(
    Array.from({ length: claims }, () => cdp.evm.requestFaucet({ address, network: 'base-sepolia', token: 'eth' })),
  );
  const hashes = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.transactionHash as string] : []));
  if (!hashes.length) throw (results[0] as PromiseRejectedResult).reason;
  const provider = getBaseSepoliaProvider();
  await Promise.all(hashes.map((h) => provider.waitForTransaction(h, 1, 60_000)));
  return hashes[hashes.length - 1];
}

/** One CDP faucet claim of `token` to `address` (no wait). Used by the user-facing faucet. */
export async function cdpFaucetClaim(address: string, token: 'eth' | 'usdc'): Promise<string> {
  const cdp = await getCdp();
  const { transactionHash } = await cdp.evm.requestFaucet({ address, network: 'base-sepolia', token });
  return transactionHash;
}
