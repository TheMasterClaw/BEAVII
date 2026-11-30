import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { IMPORT_RULES, ImportError, importAsset } from '@/lib/asset-import';
import { limit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';
// Creating, pricing and listing the test copy is three transactions.
export const maxDuration = 60;

const PER_IP_PER_HOUR = 5;
const GLOBAL_PER_DAY = 40; // the AssetLister also caps listings onchain (maxPerDay)

function clientIp(req: NextRequest) {
  return req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
}

/** GET: the rules a token must pass. */
export function GET() {
  return NextResponse.json({ rules: IMPORT_RULES });
}

/**
 * POST /api/assets/import { address, importedBy? }
 * Imports a Base mainnet token (e.g. from a launchpad) so ITFs can hold it: DEX liquidity/age gate, then a Base
 * Sepolia test copy is created, priced and listed. Returns the asset; 422 with a reason when the gate refuses it.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { address?: string; importedBy?: string };
  if (!body.address || !ethers.isAddress(body.address)) return NextResponse.json({ error: 'A Base token contract address is required.' }, { status: 400 });

  const wait = (await limit(`import:ip:${clientIp(req)}`, PER_IP_PER_HOUR, 60 * 60 * 1000)) ?? (await limit('import:global', GLOBAL_PER_DAY, 24 * 60 * 60 * 1000));
  if (wait !== null) return NextResponse.json({ error: 'Too many imports right now, try again later.', retryAfterSec: wait }, { status: 429 });

  try {
    const result = await importAsset(body.address, body.importedBy);
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof ImportError) return NextResponse.json({ error: e.message, ...(e.detail ? { market: e.detail } : {}), rules: IMPORT_RULES }, { status: e.status });
    console.error('asset import failed', e);
    return NextResponse.json({ error: 'Import failed, try again.' }, { status: 500 });
  }
}
