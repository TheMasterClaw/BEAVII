import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { FACTORY_DEPLOYED, listEtfs } from '@/lib/etf';
import { xLinks } from '@/lib/x-verification/store';

export const dynamic = 'force-dynamic';

/**
 * GET /api/managers/:address -> a manager's public profile: their verified X account (if linked), every ITF they
 * run, and totals across them.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ethers.isAddress(address)) return NextResponse.json({ error: 'invalid wallet address' }, { status: 400 });
  const manager = ethers.getAddress(address);
  try {
    const [etfs, link] = await Promise.all([FACTORY_DEPLOYED ? listEtfs(manager) : [], xLinks.byAddress(manager).catch(() => null)]);
    const totals = {
      etfs: etfs.length,
      aumUsd: etfs.reduce((a, e) => a + e.totalValueUsd, 0),
      feesEarnedUsd: etfs.reduce((a, e) => a + e.managerFeesUsd, 0),
      firstLaunch: etfs.length ? Math.min(...etfs.map((e) => e.createdAt)) : null,
    };
    return NextResponse.json({
      address: manager,
      x: link ? { username: link.username, name: link.name, verifiedAt: new Date(link.verifiedAt).toISOString() } : null,
      etfs,
      totals,
    });
  } catch (e) {
    console.error('GET /api/managers/[address] failed', e);
    return NextResponse.json({ error: 'Failed to read this manager from Base Sepolia' }, { status: 502 });
  }
}
