'use client';
/**
 * Browser side of ITF cover images: turn a picked file into a square, size-capped image, then upload it with the
 * manager's wallet signature (see /api/etfs/[address]/cover).
 */
import { COVER_MAX_BYTES, COVER_SIZE_PX, coverMessage } from './message';

export interface PreparedCover {
  blob: Blob;
  previewUrl: string; // object URL; revoke when done
}

const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];
export const COVER_ACCEPT = ACCEPTED.join(',');

/** Center-crop to a square, scale to at most COVER_SIZE_PX, and encode as WebP (JPEG if WebP is unsupported). */
export async function prepareCover(file: File): Promise<PreparedCover> {
  if (!ACCEPTED.includes(file.type)) throw new Error('Pick a PNG, JPEG, WebP, GIF or AVIF image.');
  if (file.size > 20 * 1024 * 1024) throw new Error('That image is over 20 MB.');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('Could not read that image.');
  }
  const side = Math.min(bitmap.width, bitmap.height);
  const size = Math.min(COVER_SIZE_PX, side);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not process that image.');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close();

  const encode = (type: string, q: number) => new Promise<Blob | null>((res) => canvas.toBlob(res, type, q));
  for (const q of [0.88, 0.78, 0.65, 0.5]) {
    let blob = await encode('image/webp', q);
    if (!blob || blob.type !== 'image/webp') blob = await encode('image/jpeg', q); // Safari < 17 has no WebP encoder
    if (blob && blob.size <= COVER_MAX_BYTES) return { blob, previewUrl: URL.createObjectURL(blob) };
  }
  throw new Error('Could not shrink that image under 400 KB.');
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
function base64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Sign with the manager's wallet and upload. Resolves to the new cover URL. */
export async function uploadCover(p: { vault: string; manager: string; blob: Blob; signMessage: (m: string) => Promise<string> }) {
  const buf = await p.blob.arrayBuffer();
  const issuedAt = new Date().toISOString();
  const imageSha256 = hex(await crypto.subtle.digest('SHA-256', buf));
  const signature = await p.signMessage(coverMessage({ vault: p.vault, manager: p.manager, imageSha256, issuedAt }));
  const res = await fetch(`/api/etfs/${p.vault}/cover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: base64(buf), issuedAt, signature }),
  });
  const body = (await res.json().catch(() => ({}))) as { coverUrl?: string; error?: string };
  if (!res.ok || !body.coverUrl) throw new Error(body.error ?? `Upload failed (${res.status})`);
  return body.coverUrl;
}
