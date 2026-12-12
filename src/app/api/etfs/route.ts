import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { ETF_FACTORY_ADDRESS, FACTORY_DEPLOYED, getEtfFactory } from '@/lib/etf';
import { cachedListEtfs } from '@/lib/etf-cache';
import { fundCovers } from '@/lib/fund-covers/store';
import { coverUrl } from '@/lib/fund-covers/message';

export const dynamic = 'force-dynamic';

/**
 * GET /api/etfs[?manager=0x..]: every user-created ITF (newest first), or only one manager's.
 * Served from a ~30s server cache (see @/lib/etf-cache); a new ITF can take that long to appear here.
 */
export async function GET(req: NextRequest) {
  const manager = req.nextUrl.searchParams.get('manager');
  if (manager && !ethers.isAddress(manager)) return NextResponse.json({ error: 'invalid manager address' }, { status: 400 });
  if (!FACTORY_DEPLOYED) return NextResponse.json({ deployed: false, factory: null, etfs: [] });
  try {
    const [list, protocolFeeBps, covers] = await Promise.all([
      cachedListEtfs(manager ? ethers.getAddress(manager) : null), // checksummed: one cache key per manager
      getEtfFactory().protocolFeeBps(),
      fundCovers.versions().catch(() => ({}) as Record<string, number>), // a store outage just means default art
    ]);
    const etfs = list.map((e) => {
      const v = covers[e.address.toLowerCase()];
      return v ? { ...e, coverUrl: coverUrl(e.address, v) } : e;
    });
    return NextResponse.json({ deployed: true, factory: ETF_FACTORY_ADDRESS, protocolFeeBps: Number(protocolFeeBps), etfs });
  } catch (e) {
    console.error('GET /api/etfs failed', e);
    return NextResponse.json({ error: 'Failed to read ITFs from Base Sepolia' }, { status: 502 });
  }
}
