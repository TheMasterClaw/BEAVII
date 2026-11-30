'use client';

import { useEffect, useState } from 'react';
import type { NavHistoryResponse, NavPointDto } from './nav-history';
import { fmtPct, fmtUsd } from './chart-utils';

const MAX_PER_REQUEST = 10; // /api/nav-history limit

/** NAV history for any number of ITFs, fetched in batches the API accepts. `null` while loading. */
export function useNavHistoryBatched(etfs: string[], days: number) {
  const [history, setHistory] = useState<Record<string, NavPointDto[]> | null>(null);
  const key = [...new Set(etfs.map((a) => a.toLowerCase()))].sort().join(',');
  useEffect(() => {
    if (!key) return setHistory({});
    let cancelled = false;
    const all = key.split(',');
    const chunks: string[][] = [];
    for (let i = 0; i < all.length; i += MAX_PER_REQUEST) chunks.push(all.slice(i, i + MAX_PER_REQUEST));
    Promise.all(
      chunks.map((c) =>
        fetch(`/api/nav-history?${c.map((a) => `etf=${a}`).join('&')}&days=${days}`)
          .then((r) => (r.ok ? (r.json() as Promise<NavHistoryResponse>) : null))
          .catch(() => null),
      ),
    ).then((res) => {
      if (!cancelled) setHistory(Object.assign({}, ...res.map((r) => r?.history ?? {})));
    });
    return () => {
      cancelled = true;
    };
  }, [key, days]);
  return history;
}

const W = 120;
const H = 32;

/** Tiny NAV trend: line in the recessive ink, the latest point marked in the accent, % change beside it. */
export function NavSparkline({ points, days }: { points: NavPointDto[] | undefined; days: number }) {
  if (!points || points.length < 2) {
    return <span className="font-mono text-[11px] text-muted-foreground">{points ? 'No history yet' : ''}</span>;
  }
  const first = points[0];
  const last = points[points.length - 1];
  const vs = points.map((p) => p.nav);
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  const t0 = first.t;
  const span = last.t - t0 || 1;
  const x = (t: number) => 2 + ((t - t0) / span) * (W - 6);
  const y = (v: number) => 3 + (hi === lo ? 0.5 : 1 - (v - lo) / (hi - lo)) * (H - 6);
  const change = first.nav > 0 ? (last.nav / first.nav - 1) * 100 : 0;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.nav).toFixed(1)}`).join('');

  return (
    <span className="flex items-center gap-2" title={`${fmtUsd(first.nav, 4)} → ${fmtUsd(last.nav, 4)}`}>
      <svg width={W} height={H} role="img" aria-label={`NAV per share ${fmtPct(change, 2)} over ${days} days, from ${fmtUsd(first.nav, 4)} to ${fmtUsd(last.nav, 4)}`}>
        <path d={d} fill="none" stroke="var(--muted-foreground)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={x(last.t)} cy={y(last.nav)} r={2.5} fill="var(--viz-1)" />
      </svg>
      <span className="w-16 text-right font-mono text-xs font-medium tabular-nums">{fmtPct(change, 2)}</span>
    </span>
  );
}
