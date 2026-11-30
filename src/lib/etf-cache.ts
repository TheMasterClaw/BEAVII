/**
 * Server data cache for the public ETF read routes (/api/etfs, /api/etfs/:address without ?account).
 *
 * listEtfs is one eth_call per ITF against the public Base Sepolia RPC (~25 req/s), and the dashboard polls it, so
 * uncached it scales with viewers x ITFs. NAV only moves on an oracle price sync or a deposit/redeem/rebalance, so a
 * short TTL loses nothing; server-side writes (price sync, rebalance, set-weights) also bust the tag immediately.
 *
 * Deliberately NOT used by: agent tools/MCP, admin health, NAV snapshot recording, or any per-account read. Those
 * act on, or report, live state and keep calling @/lib/etf directly.
 */
import { revalidateTag, unstable_cache } from 'next/cache';
import { isFactoryEtf, listEtfs, readEtfDetail } from '@/lib/etf';

export const ETFS_TAG = 'etfs';
/** Seconds. A user-created ITF (created from the wallet, so the server is not told) appears in lists within this. */
const LIST_TTL = 30;
const DETAIL_TTL = 60;

export const cachedListEtfs = unstable_cache(async (manager: string | null) => listEtfs(manager), ['etfs:list:v1'], {
  revalidate: LIST_TTL,
  tags: [ETFS_TAG],
});

/** Public (account-less) detail. Callers must pass a checksummed address so one ITF has one cache key. */
export const cachedEtfDetail = unstable_cache(async (address: string) => readEtfDetail(address, null), ['etfs:detail:v1'], {
  revalidate: DETAIL_TTL,
  tags: [ETFS_TAG],
});

class NotAFactoryEtf extends Error {}
// Being a factory vault never changes once true, so positives are cached for a day. Negatives are never cached
// (the inner function throws instead), or a just-created ITF would 404 until the entry expired.
const positiveIsFactoryEtf = unstable_cache(
  async (address: string) => {
    if (!(await isFactoryEtf(address))) throw new NotAFactoryEtf();
    return true;
  },
  ['etfs:is-vault:v1'],
  { revalidate: 86_400 },
);

/** isFactoryEtf with positive results cached. RPC failures still throw (callers map those to 502, not 404). */
export async function cachedIsFactoryEtf(address: string): Promise<boolean> {
  try {
    return await positiveIsFactoryEtf(address.toLowerCase());
  } catch (e) {
    if (e instanceof NotAFactoryEtf) return false;
    throw e;
  }
}

/** Drop cached ETF reads after a server-side write that moves NAV or holdings. Never throws. */
export function invalidateEtfCache() {
  try {
    revalidateTag(ETFS_TAG);
  } catch (e) {
    // Outside a request scope (scripts, tests) there is no cache to bust.
    console.warn('etf cache: revalidateTag failed', (e as Error)?.message);
  }
}
