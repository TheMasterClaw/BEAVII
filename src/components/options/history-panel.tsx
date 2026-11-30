'use client';

import { useEffect, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { explorerUrl } from '@/config/base-sepolia';

interface Leg {
  venue: 'pool' | 'book';
  action: string;
  seriesId: string;
  size: number;
  cash: number;
}
interface Chain {
  seriesIds: string[];
  netCash: number;
  orders: { txHash: string; time: number | null; combo: boolean; roll: boolean; legs: Leg[]; netCash: number }[];
}

const usd = (n: number) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })}`;
const when = (t: number | null) => (t ? new Date(t * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

/**
 * Order chains: every order (a multi-leg combo is one order), linked from first open through rolls to the final close,
 * with net cash per order and per chain. `describe` turns a series id into "tTSLAc 380 call Dec 4".
 */
export function HistoryPanel({ account, refreshKey, describe, openSeries }: { account: string; refreshKey: number; describe: (seriesId: string) => string; openSeries: Set<string> }) {
  const [chains, setChains] = useState<Chain[] | null>(null);
  const [complete, setComplete] = useState(true);
  useEffect(() => {
    if (!account) return;
    let stale = false;
    fetch(`/api/options/history?address=${account}`)
      .then((r) => r.json())
      .then((j) => {
        if (stale || j.error) return;
        setChains(j.chains);
        setComplete(j.complete);
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [account, refreshKey]);

  if (!account || !chains) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Order chains</CardTitle>
        <CardDescription>
          Each chain follows a position from its first trade through every roll to its close. Net cash is what the chain has
          paid or brought in so far (open positions are still worth something on top).
          {!complete && ' Still scanning older blocks: refresh to load more.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!chains.length && <p className="text-sm text-muted-foreground">No options trades yet.</p>}
        {chains.map((c, i) => {
          const open = c.seriesIds.some((id) => openSeries.has(id));
          return (
            <div key={i} className="rounded-md border p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">{[...new Set(c.seriesIds.map(describe))].join(' → ')}</span>
                <span className="flex items-center gap-2 text-sm tabular-nums">
                  <Badge variant={open ? 'secondary' : 'outline'}>{open ? 'Open' : 'Closed'}</Badge>
                  <span className={c.netCash >= 0 ? 'text-success' : 'text-destructive'}>{usd(c.netCash)}</span>
                </span>
              </div>
              <ol className="space-y-1 text-xs tabular-nums">
                {c.orders.map((o) => (
                  <li key={o.txHash} className="flex flex-wrap items-baseline justify-between gap-2 border-t pt-1">
                    <span>
                      <span className="text-muted-foreground">{when(o.time)}</span>{' '}
                      {o.roll && <Badge variant="outline" className="mr-1 h-4 px-1 text-[10px]">Roll</Badge>}
                      {o.combo && !o.roll && <Badge variant="outline" className="mr-1 h-4 px-1 text-[10px]">{o.legs.length}-leg</Badge>}
                      {o.legs.map((l, j) => (
                        <span key={j} className="mr-2">
                          {l.action} {l.size.toLocaleString('en-US', { maximumFractionDigits: 4 })} {describe(l.seriesId)}
                          <span className="text-muted-foreground"> ({l.venue})</span>
                        </span>
                      ))}
                    </span>
                    <span>
                      <span className={o.netCash >= 0 ? 'text-success' : 'text-destructive'}>{usd(o.netCash)}</span>{' '}
                      <a className="underline text-muted-foreground" href={explorerUrl(o.txHash, 'tx')} target="_blank" rel="noreferrer">
                        tx
                      </a>
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
