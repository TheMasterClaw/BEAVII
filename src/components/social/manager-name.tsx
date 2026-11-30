'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { BadgeCheck } from 'lucide-react';
import { cn } from '@/lib/utils';

export type XHandle = { username: string; name: string } | null;

// One cache and one in-flight batch for the whole page: every <ManagerName> on screen costs a single request.
const cache = new Map<string, XHandle>();
const listeners = new Set<() => void>();
let queued = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

function flush() {
  timer = null;
  const batch = [...queued];
  queued = new Set();
  for (let i = 0; i < batch.length; i += 50) {
    const chunk = batch.slice(i, i + 50);
    fetch(`/api/managers?${chunk.map((a) => `address=${a}`).join('&')}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ handles: Record<string, XHandle> }>) : null))
      .catch(() => null)
      .then((body) => {
        for (const a of chunk) cache.set(a, body?.handles?.[a] ?? null);
        listeners.forEach((l) => l());
      });
  }
}

function request(addresses: string[]) {
  for (const a of addresses) if (!cache.has(a)) queued.add(a);
  if (queued.size && !timer) timer = setTimeout(flush, 30);
}

/** Verified X handles for wallets; `undefined` while loading, `null` when the wallet has none. */
export function useXHandles(addresses: string[]): Record<string, XHandle | undefined> {
  const key = [...new Set(addresses.filter(Boolean).map((a) => a.toLowerCase()))].sort().join(',');
  const [, bump] = useState(0);
  useEffect(() => {
    if (!key) return;
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    request(key.split(','));
    return () => {
      listeners.delete(l);
    };
  }, [key]);
  return Object.fromEntries(key ? key.split(',').map((a) => [a, cache.get(a)]) : []);
}

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * A wallet as a person: "@handle ✓" when they linked X, else the short address. Links to their manager profile.
 * `you` renders "you" for the connected account.
 */
export function ManagerName({ address, you, link = true, className }: { address: string; you?: string; link?: boolean; className?: string }) {
  const a = address.toLowerCase();
  const handle = useXHandles([a])[a];
  const isYou = Boolean(you && you.toLowerCase() === a);
  const label = isYou ? (
    'you'
  ) : handle ? (
    <span className="inline-flex items-center gap-0.5">
      @{handle.username}
      <BadgeCheck className="h-3.5 w-3.5 text-brand" aria-label="Verified X account" />
    </span>
  ) : (
    <span className="font-mono">{shortAddress(address)}</span>
  );
  if (!link) return <span className={className}>{label}</span>;
  return (
    <Link href={`/dashboard/managers/${address}`} className={cn('underline decoration-foreground/25 underline-offset-2 hover:decoration-brand', className)}>
      {label}
    </Link>
  );
}
