import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { xLinks } from '@/lib/x-verification/store';

export const dynamic = 'force-dynamic';

const MAX = 50;

/**
 * GET /api/managers?address=0x..&address=0x..
 * -> { handles: { [address]: { username, name } | null } } : verified X accounts for a batch of wallets (public).
 * Lets lists show "@handle" next to managers without one request per row.
 */
export async function GET(req: NextRequest) {
  const addrs = [...new Set(req.nextUrl.searchParams.getAll('address').map((a) => a.toLowerCase()))];
  if (!addrs.length || addrs.length > MAX || !addrs.every((a) => ethers.isAddress(a))) {
    return NextResponse.json({ error: `address must be 1-${MAX} wallet addresses` }, { status: 400 });
  }
  try {
    const links = await Promise.all(addrs.map((a) => xLinks.byAddress(a).catch(() => null)));
    const handles = Object.fromEntries(addrs.map((a, i) => [a, links[i] ? { username: links[i]!.username, name: links[i]!.name } : null]));
    return NextResponse.json({ handles }, { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=600' } });
  } catch (e) {
    console.error('GET /api/managers failed', e);
    return NextResponse.json({ handles: Object.fromEntries(addrs.map((a) => [a, null])) });
  }
}
