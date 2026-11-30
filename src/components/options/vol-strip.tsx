'use client';

import { useEffect, useState } from 'react';

interface VolData {
  realized10: number | null;
  realized30: number | null;
  realized90: number | null;
  history: number[];
  ivRank: number | null;
  ivPercentile: number | null;
  yearLow: number | null;
  yearHigh: number | null;
}

/** Tiny line of the year's 30-day realised vol. */
function MiniLine({ values }: { values: number[] }) {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${((i / (values.length - 1)) * 80).toFixed(1)},${(18 - ((v - lo) / (hi - lo || 1)) * 16).toFixed(1)}`).join('');
  return (
    <svg width={80} height={20} viewBox="0 0 80 20" aria-hidden className="overflow-visible">
      <path d={d} fill="none" strokeWidth={1.25} className="stroke-muted-foreground" />
    </svg>
  );
}

const pct = (n: number | null | undefined) => (n == null ? '—' : `${(n * 100).toFixed(0)}%`);

/**
 * Implied vol the pool prices at, IV rank / percentile against the stock's past year of 30-day realised vol, and
 * realised vol over 10/30/90 days. High IV rank favours selling premium; low favours buying.
 */
export function VolStrip({ symbol, iv }: { symbol: string; iv: number | null }) {
  const [d, setD] = useState<VolData | null>(null);
  useEffect(() => {
    let stale = false;
    setD(null);
    fetch(`/api/options/vol?symbol=${encodeURIComponent(symbol)}${iv ? `&iv=${iv}` : ''}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => !stale && setD(j))
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [symbol, iv]);
  if (!d) return null;
  const rank = d.ivRank;
  const hint = rank == null ? '' : rank >= 50 ? 'Vol is rich vs its year: selling premium is favoured' : 'Vol is cheap vs its year: buying options is favoured';
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs tabular-nums">
      <span>
        <span className="text-muted-foreground">IV </span>
        <span className="font-medium">{pct(iv)}</span>
      </span>
      <span title="Where IV sits between the year's lowest and highest 30-day realised vol">
        <span className="text-muted-foreground">IV rank </span>
        <span className={`font-medium ${rank == null ? '' : rank >= 50 ? 'text-destructive' : 'text-success'}`}>{rank == null ? '—' : rank.toFixed(0)}</span>
        <span className="text-muted-foreground"> · pctl {d.ivPercentile == null ? '—' : d.ivPercentile.toFixed(0)}</span>
      </span>
      <span>
        <span className="text-muted-foreground">Realised 10/30/90d </span>
        {pct(d.realized10)} / {pct(d.realized30)} / {pct(d.realized90)}
      </span>
      {d.history.length > 2 && (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          1y 30d vol <MiniLine values={d.history} />
        </span>
      )}
      {hint && <span className="text-muted-foreground">{hint}</span>}
    </div>
  );
}
