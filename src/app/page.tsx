import { ethers } from 'ethers';
import { FACTORY_DEPLOYED } from '@/lib/etf';
import { cachedEtfDetail, cachedListEtfs } from '@/lib/etf-cache';
import { isTestFund, type EtfDetail, type EtfSummary } from '@/lib/etf-shared';
import { fundCovers } from '@/lib/fund-covers/store';
import { coverUrl } from '@/lib/fund-covers/message';
import { HomePage, type LedgerData } from './home-page';

// Regenerated in the background at most every 30s (the ITF list cache TTL), so visitors get finished HTML
// instead of skeletons that wait on the JS bundle and two API round trips.
export const revalidate = 30;

/** Past this the page ships without data and the browser fetches it, rather than holding the first paint. */
const SERVER_READ_BUDGET_MS = 2500;

async function readLedger(): Promise<LedgerData> {
  if (!FACTORY_DEPLOYED) return { funds: [], flagship: null };
  const [list, covers] = await Promise.all([
    cachedListEtfs(null),
    fundCovers.versions().catch(() => ({}) as Record<string, number>),
  ]);
  const withCover = <T extends { address: string }>(e: T): T => {
    const v = covers[e.address.toLowerCase()];
    return v ? { ...e, coverUrl: coverUrl(e.address, v) } : e;
  };
  const funds: EtfSummary[] = list
    .filter((e) => !isTestFund(e))
    .sort((a, b) => b.totalValueUsd - a.totalValueUsd)
    .map(withCover);
  // Checksummed: one cache key per ITF, shared with /api/etfs/:address.
  const flagship: EtfDetail | null = funds[0]
    ? await cachedEtfDetail(ethers.getAddress(funds[0].address)).then(withCover).catch(() => null)
    : null;
  return { funds, flagship };
}

export default async function Page() {
  const empty: LedgerData = { funds: null, flagship: null };
  const initial = await Promise.race([
    readLedger().catch((e) => {
      console.error('landing: server read failed, client will fetch', e);
      return empty;
    }),
    new Promise<LedgerData>((resolve) => setTimeout(() => resolve(empty), SERVER_READ_BUDGET_MS)),
  ]);
  return <HomePage initial={initial} />;
}
