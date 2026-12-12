'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { explorerUrl } from '@/config/base-sepolia';
import { ManagerName } from '@/components/social/manager-name';
import { formatAge } from '@/lib/utils';
import type { ActivityEvent } from '@/lib/activity/store';

const usd = (n: number | null) => (n == null ? '' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 100 ? 0 : 2 }));
const qty = (n: number | null) => (n == null ? '' : n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 0 : 4 }));

type Props = {
  /** Only these ITFs (omit for every ITF). */
  etfs?: string[];
  /** Only this wallet's own actions. */
  actor?: string;
  /** Names for ITF addresses; when given, each row says which ITF it was. */
  etfNames?: Record<string, string>;
  /** The connected account, shown as "you". */
  you?: string;
  limit?: number;
  /** Bump to refetch (e.g. after the user's own transaction). */
  refreshKey?: unknown;
  empty?: string;
};

type State = { enabled: boolean; events: ActivityEvent[] } | null;

/** Re-fetching shortly after mount picks up the user's own just-confirmed transaction once the server ingests it. */
export function useActivity({ etfs, actor, limit = 20, refreshKey }: Pick<Props, 'etfs' | 'actor' | 'limit' | 'refreshKey'>) {
  const [state, setState] = useState<State>(null);
  const etfKey = (etfs ?? []).map((a) => a.toLowerCase()).sort().join(',');
  const filtered = etfs !== undefined;
  const load = useCallback(async () => {
    const q = new URLSearchParams();
    for (const a of etfKey ? etfKey.split(',') : []) q.append('etf', a);
    if (actor) q.set('actor', actor);
    q.set('limit', String(limit));
    const res = await fetch(`/api/activity?${q}`, { cache: 'no-store' }).catch(() => null);
    const body = res?.ok ? ((await res.json()) as State) : null;
    setState(body ?? { enabled: false, events: [] });
  }, [etfKey, actor, limit]);

  useEffect(() => {
    if (filtered && !etfKey) return setState({ enabled: true, events: [] });
    load();
    const again = setTimeout(load, 4_000);
    const poll = setInterval(load, 60_000);
    return () => {
      clearTimeout(again);
      clearInterval(poll);
    };
  }, [load, refreshKey, filtered, etfKey]);
  return state;
}

function Sentence({ e, you, etfName }: { e: ActivityEvent; you?: string; etfName?: string }) {
  const who = e.actor ? <ManagerName address={e.actor} you={you} /> : null;
  const of = etfName ? (
    <>
      {' '}
      <Link href={`/dashboard/etfs/${e.etf}`} className="font-medium hover:text-brand">
        {etfName}
      </Link>
    </>
  ) : null;
  switch (e.kind) {
    case 'launch':
      return (
        <>
          {who} launched {etfName ? of : <span className="font-medium">{e.detail}</span>}
          {e.shares ? <> with {e.shares} stocks</> : null}
        </>
      );
    case 'buy':
      return <>{who} bought <Num>{usd(e.usd)}</Num> of{of ?? ' this ITF'}</>;
    case 'redeem':
      return <>{who} sold <Num>{qty(e.shares)}</Num> shares{etfName && <> of{of}</>} {e.usd != null ? <>for <Num>{usd(e.usd)}</Num></> : e.detail}</>;
    case 'redeem-in-kind':
      return <>{who} sold <Num>{qty(e.shares)}</Num> shares{etfName && <> of{of}</>} for the stock tokens</>;
    case 'rebalance':
      return <>Rebalanced{of} at <Num>{usd(e.usd)}</Num> AUM</>;
    case 'weights':
      return <>New target weights{of}: <span className="text-muted-foreground">{e.detail}</span></>;
    case 'asset-added':
      return <>Added <span className="font-medium">{e.detail}</span>{etfName && <> to{of}</>}</>;
    case 'asset-removed':
      return <>Removed <span className="font-medium">{e.detail}</span>{etfName && <> from{of}</>}</>;
    case 'fees-queued':
      return <>Fee change scheduled{of}: <span className="text-muted-foreground">{e.detail}</span></>;
    case 'fees-updated':
      return <>Fees set{of}: <span className="text-muted-foreground">{e.detail}</span></>;
    case 'management-fee':
      return <>Management fee accrued{of}: <Num>{usd(e.usd)}</Num></>;
    default:
      return <>{e.kind}</>;
  }
}

/**
 * A launch transaction also emits the initial fee setting and one AssetAdded per stock. Fold those into the launch
 * row ("launched X with 7 stocks") so a new ITF is one line, not nine.
 */
export function collapseLaunches(events: ActivityEvent[]): ActivityEvent[] {
  const launchTx = new Map(events.filter((e) => e.kind === 'launch').map((e) => [e.tx, e]));
  if (!launchTx.size) return events;
  const assets = new Map<string, number>();
  for (const e of events) if (e.kind === 'asset-added' && launchTx.has(e.tx)) assets.set(e.tx, (assets.get(e.tx) ?? 0) + 1);
  return events
    .filter((e) => !launchTx.has(e.tx) || e.kind === 'launch' || e.kind === 'buy')
    .map((e) => (e.kind === 'launch' && assets.get(e.tx) ? { ...e, shares: assets.get(e.tx)! } : e));
}

const Num = ({ children }: { children: React.ReactNode }) => <span className="font-mono tabular-nums">{children}</span>;

/** Ruled list of onchain ITF activity, newest first. Renders nothing when the server has no activity backend. */
export function ActivityFeed({ etfs, actor, etfNames, you, limit = 20, refreshKey, empty = 'No activity yet.' }: Props) {
  const state = useActivity({ etfs, actor, limit, refreshKey });
  const now = Math.floor(Date.now() / 1000);

  if (state && !state.enabled) {
    return <p className="text-sm text-muted-foreground">Activity isn’t available on this server yet.</p>;
  }
  if (!state) {
    return (
      <ul aria-busy="true" className="divide-y divide-foreground/10">
        {Array.from({ length: 3 }, (_, i) => (
          <li key={i} className="py-3">
            <div className="h-4 w-2/3 animate-pulse rounded bg-muted" />
          </li>
        ))}
      </ul>
    );
  }
  const rows = collapseLaunches(state.events);
  if (!rows.length) return <p className="text-sm text-muted-foreground">{empty}</p>;

  return (
    <ul className="divide-y divide-foreground/10">
      {rows.map((e) => (
        <li key={e.id} className="flex items-baseline gap-4 py-3 text-sm">
          <time dateTime={new Date(e.t * 1000).toISOString()} title={new Date(e.t * 1000).toLocaleString()} className="w-20 shrink-0 font-mono text-[11px] text-muted-foreground">
            {formatAge(now - e.t)} ago
          </time>
          <span className="min-w-0 flex-1 break-words">
            <Sentence e={e} you={you} etfName={etfNames?.[e.etf]} />
          </span>
          <a href={explorerUrl(e.tx, 'tx')} target="_blank" rel="noreferrer" aria-label="View transaction" className="shrink-0 text-muted-foreground hover:text-foreground">
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </li>
      ))}
    </ul>
  );
}
