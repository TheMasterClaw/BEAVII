import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { readEtfDetail } from '@/lib/etf';
import { cachedEtfDetail, cachedIsFactoryEtf } from '@/lib/etf-cache';

export const dynamic = 'force-dynamic';

/**
 * GET /api/etfs/:address[?account=0x..]: holdings, fees, manager earnings, and the account's position.
 * Without ?account the response comes from a ~60s server cache. With ?account it is always read live, so a
 * user's own deposit or redeem shows up as soon as it confirms.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const account = req.nextUrl.searchParams.get('account');
  if (!ethers.isAddress(address)) return NextResponse.json({ error: 'invalid ETF address' }, { status: 400 });
  if (account && !ethers.isAddress(account)) return NextResponse.json({ error: 'invalid account' }, { status: 400 });
  try {
    if (!(await cachedIsFactoryEtf(address))) return NextResponse.json({ error: 'not an ETF from this factory' }, { status: 404 });
    const etf = ethers.getAddress(address);
    return NextResponse.json(account ? await readEtfDetail(etf, account) : await cachedEtfDetail(etf));
  } catch (e) {
    console.error('GET /api/etfs/[address] failed', e);
    return NextResponse.json({ error: 'Failed to read ETF from Base Sepolia' }, { status: 502 });
  }
}
