import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { MAX_QUERY, activityStore, type ActivityKind } from '@/lib/activity/store';
import { ingestTx } from '@/lib/activity/indexer';
import { limit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

const MAX_ETFS = 50;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;

const KINDS = new Set<string>([
  'launch', 'buy', 'redeem', 'redeem-in-kind', 'rebalance', 'weights', 'asset-added', 'asset-removed', 'fees-queued', 'fees-updated', 'management-fee', 'fee',
]);

const tableMissing = (e: unknown) => String((e as Error)?.message).includes('PGRST205');

/**
 * GET /api/activity?etf=0x..&etf=0x..&actor=0x..&kind=buy&limit=30
 * -> { enabled, events: ActivityEvent[] } newest first. No filters = activity across every ITF.
 * kind=fee (with etf) returns fee records for earnings history, up to 1000.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const etfs = [...new Set(sp.getAll('etf').map((a) => a.toLowerCase()))];
  const actor = sp.get('actor')?.toLowerCase() || undefined;
  if (etfs.length > MAX_ETFS || !etfs.every((a) => ethers.isAddress(a))) {
    return NextResponse.json({ error: `etf must be up to ${MAX_ETFS} vault addresses` }, { status: 400 });
  }
  if (actor && !ethers.isAddress(actor)) return NextResponse.json({ error: 'invalid actor address' }, { status: 400 });
  const kinds = sp.getAll('kind') as ActivityKind[];
  if (kinds.some((k) => !KINDS.has(k))) return NextResponse.json({ error: 'unknown kind' }, { status: 400 });
  if (kinds.includes('fee') && !etfs.length) return NextResponse.json({ error: 'kind=fee needs etf' }, { status: 400 });
  // Fee history feeds an earnings chart, so it may ask for more rows than a feed does.
  const max = kinds.includes('fee') ? MAX_QUERY : 100;
  const n = Math.min(max, Math.max(1, Number(sp.get('limit')) || 30));
  if (!activityStore.enabled()) return NextResponse.json({ enabled: false, events: [] });
  try {
    const events = await activityStore.query({ etfs: etfs.length ? etfs : undefined, actor, kinds: kinds.length ? kinds : undefined, limit: n });
    return NextResponse.json({ enabled: true, events }, { headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=60' } });
  } catch (e) {
    if (tableMissing(e)) {
      console.warn('activity table missing: apply supabase/migrations/20261130010000_etf_activity.sql');
      return NextResponse.json({ enabled: false, events: [] });
    }
    console.error('GET /api/activity failed', e);
    return NextResponse.json({ error: 'Failed to read activity' }, { status: 502 });
  }
}

/**
 * POST /api/activity { tx: "0x…" }: record what a confirmed transaction did to any ITF.
 * Anyone may call it: the server reads the receipt from the chain and keeps only logs from verified vaults.
 */
export async function POST(req: NextRequest) {
  const ip = req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';
  const wait = await limit(`activity-ingest:${ip}`, 30, 60_000);
  if (wait !== null) return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': String(wait) } });
  const { tx } = (await req.json().catch(() => ({}))) as { tx?: string };
  if (!tx || !TX_RE.test(tx)) return NextResponse.json({ error: 'tx must be a transaction hash' }, { status: 400 });
  if (!activityStore.enabled()) return NextResponse.json({ enabled: false, recorded: 0 });
  try {
    // The wallet's RPC can see a receipt a moment before ours does: retry briefly before giving up.
    for (let attempt = 0; attempt < 4; attempt++) {
      const events = await ingestTx(tx);
      if (events) return NextResponse.json({ enabled: true, recorded: events.length });
      await new Promise((r) => setTimeout(r, 1500));
    }
    return NextResponse.json({ error: 'Transaction not found yet' }, { status: 404 });
  } catch (e) {
    if (tableMissing(e)) return NextResponse.json({ enabled: false, recorded: 0 });
    console.error('POST /api/activity failed', e);
    return NextResponse.json({ error: 'Failed to record activity' }, { status: 502 });
  }
}
