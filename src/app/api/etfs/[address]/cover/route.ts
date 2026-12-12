import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { getEtfVault } from '@/lib/etf';
import { cachedIsFactoryEtf } from '@/lib/etf-cache';
import { signedBy } from '@/lib/agent-accounts/owner-auth';
import { agentStore } from '@/lib/agent-accounts/store';
import { limit } from '@/lib/rate-limit';
import { clientIp } from '@/lib/client-ip';
import { fundCovers } from '@/lib/fund-covers/store';
import { COVER_MAX_BYTES, COVER_TYPES, coverMessage, coverUrl, type CoverType } from '@/lib/fund-covers/message';

export const dynamic = 'force-dynamic';

const MAX_AGE_MS = 10 * 60 * 1000;

/** The image type from its first bytes. Only raster formats are accepted (no SVG: it can carry script). */
function sniff(b: Buffer): CoverType | null {
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  return null;
}

/** GET /api/etfs/:address/cover: the manager's cover image, or 404 when the fund uses its default art. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ethers.isAddress(address)) return NextResponse.json({ error: 'invalid ETF address' }, { status: 400 });
  const cover = await fundCovers.get(address).catch(() => null);
  if (!cover) return NextResponse.json({ error: 'no cover' }, { status: 404 });
  return new NextResponse(new Uint8Array(Buffer.from(cover.data, 'base64')), {
    headers: {
      'Content-Type': cover.mime,
      // URLs carry ?v=<updatedAt>, so a replaced cover gets a new URL and this one can be cached for good.
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * POST /api/etfs/:address/cover { image: base64, issuedAt, signature }
 * Sets the fund's cover. The signature must come from the vault's onchain owner (its manager) over coverMessage(),
 * which commits to the image's sha256, so a signature cannot be reused for a different picture or fund.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ethers.isAddress(address)) return NextResponse.json({ error: 'invalid ETF address' }, { status: 400 });
  if (!fundCovers.enabled()) return NextResponse.json({ error: 'Cover uploads are not enabled on this deployment.' }, { status: 503 });

  const wait = await limit(`cover:ip:${clientIp(req.headers)}`, 20, 60 * 60 * 1000);
  if (wait !== null) return NextResponse.json({ error: 'Too many uploads, try again later.', retryAfterSec: wait }, { status: 429 });

  const raw = await req.text();
  if (raw.length > Math.ceil(COVER_MAX_BYTES * 1.4) + 2048) return NextResponse.json({ error: 'Image is too large.' }, { status: 413 });
  let body: { image?: unknown; issuedAt?: unknown; signature?: unknown };
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  const { image, issuedAt, signature } = body;
  if (typeof image !== 'string' || typeof issuedAt !== 'string' || typeof signature !== 'string' || !signature.startsWith('0x')) {
    return NextResponse.json({ error: 'image, issuedAt and signature are required' }, { status: 400 });
  }
  const bytes = Buffer.from(image, 'base64');
  if (bytes.length === 0 || bytes.length > COVER_MAX_BYTES) return NextResponse.json({ error: 'Image must be under 400 KB.' }, { status: 413 });
  const mime = sniff(bytes);
  if (!mime || !COVER_TYPES.includes(mime)) return NextResponse.json({ error: 'Use a PNG, JPEG or WebP image.' }, { status: 415 });

  const issued = Date.parse(issuedAt);
  if (!Number.isFinite(issued) || Date.now() - issued > MAX_AGE_MS || issued - Date.now() > 60_000) {
    return NextResponse.json({ error: 'Signature expired, sign again.' }, { status: 401 });
  }

  try {
    if (!(await cachedIsFactoryEtf(address))) return NextResponse.json({ error: 'not an ETF from this factory' }, { status: 404 });
    const vault = address.toLowerCase();
    const manager = String(await getEtfVault(ethers.getAddress(address)).owner()).toLowerCase();
    const message = coverMessage({ vault, manager, imageSha256: createHash('sha256').update(bytes).digest('hex'), issuedAt });
    if (!(await signedBy(manager, message, signature))) {
      return NextResponse.json({ error: 'Only the ITF manager can change its cover.' }, { status: 403 });
    }
    const id = createHash('sha256').update(message).digest('hex');
    if (!(await agentStore().claimOnce(`coversig:${id}`, Math.ceil(MAX_AGE_MS / 1000) + 120))) {
      return NextResponse.json({ error: 'Signature already used, sign again.' }, { status: 401 });
    }
    const updatedAt = Date.now();
    await fundCovers.put({ address: vault, mime, data: bytes.toString('base64'), updatedAt, updatedBy: manager });
    return NextResponse.json({ ok: true, coverUrl: coverUrl(vault, updatedAt) });
  } catch (e) {
    console.error('POST /api/etfs/[address]/cover failed', e);
    return NextResponse.json({ error: 'Could not save the cover, try again.' }, { status: 502 });
  }
}
