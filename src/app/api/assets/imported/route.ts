import { NextResponse } from 'next/server';
import { importedAssets, importedToTestStock } from '@/lib/imported-assets/store';

export const dynamic = 'force-dynamic';

/** GET /api/assets/imported: user-imported Base tokens, in the same shape as the static stock/crypto catalog. */
export async function GET() {
  const list = await importedAssets.all().catch((e) => {
    console.error('imported assets read failed', e);
    return [];
  });
  return NextResponse.json({ enabled: importedAssets.enabled(), assets: list.map(importedToTestStock) });
}
