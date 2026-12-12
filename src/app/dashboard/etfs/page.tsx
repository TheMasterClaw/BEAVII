'use client';

import { useEffect, useState } from 'react';
import { useApi } from '@/hooks/use-api';
import Link from 'next/link';
import { FundCover, coverTheme } from '@/components/FundCover';
import { Plus, RefreshCw } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { bpsToPct, hasInvestors, isTestFund, type EtfSummary } from '@/lib/etf-shared';
import { useInjectedWallet } from '@/hooks/use-injected-wallet';
import { NavSparkline, useNavHistoryBatched } from '@/components/charts/sparkline';
import { Leaderboard } from '@/components/etf/leaderboard';
import { ManagerName } from '@/components/social/manager-name';
import type { Portfolio } from '@/lib/etf';

const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 });

export default function EtfDirectoryPage() {
  const { account } = useInjectedWallet();
  const [tab, setTab] = useState<'all' | 'leaderboard' | 'mine'>('all');
  const mineNoWallet = tab === 'mine' && !account;
  const list = useApi<{ deployed: boolean; etfs: EtfSummary[] }>(
    mineNoWallet ? null : `/api/etfs${tab === 'mine' ? `?manager=${account}` : ''}`,
  );
  const notDeployed = list.data && !list.data.deployed;
  const fetched: EtfSummary[] | null = mineNoWallet ? [] : notDeployed ? null : (list.data?.etfs ?? null);
  // Our own test runs' funds stay out of the public tabs; a manager still sees theirs under "Managed by you".
  const etfs = fetched && tab !== 'mine' ? fetched.filter((e) => !isTestFund(e)) : fetched;
  const error = notDeployed ? 'The ITF factory is not deployed yet.' : (list.error?.message ?? null);
  const loading = list.isFetching;
  const portfolio = useApi<Portfolio>(account ? `/api/portfolio?account=${account}` : null);
  const owned = new Map((portfolio.data?.positions ?? []).map((p) => [p.etf.address.toLowerCase(), p]));
  const ownedValue = (portfolio.data?.positions ?? []).reduce((a, p) => a + p.valueUsd, 0);
  const load = () => {
    list.refresh();
    if (account) portfolio.refresh();
  };

  // Deep link: /dashboard/etfs?tab=leaderboard (read once on mount; the page is statically prerendered).
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'leaderboard' || t === 'mine') setTab(t);
  }, []);

  const history = useNavHistoryBatched((etfs ?? []).map((e) => e.address), 30);
  const mine = tab === 'mine';
  const totalEarned = (etfs ?? []).reduce((a, e) => a + e.managerFeesUsd, 0);
  const totalAum = (etfs ?? []).reduce((a, e) => a + e.totalValueUsd, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-5xl leading-[0.95] sm:text-6xl">ITFs</h1>
          <p className="mt-1 text-muted-foreground">Stock baskets built and managed by the community on Base Sepolia.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            <RefreshCw className={`mr-1 h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </Button>
          <Button size="sm" asChild>
            <Link href="/dashboard/create">
              <Plus className="mr-1 h-4 w-4" /> Launch an ITF
            </Link>
          </Button>
        </div>
      </div>

      <div role="tablist" className="inline-flex rounded-lg border bg-card p-1 font-mono text-xs">
        {(['all', 'leaderboard', 'mine'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => {
              setTab(t);
              window.history.replaceState(null, '', t === 'all' ? '/dashboard/etfs' : `/dashboard/etfs?tab=${t}`);
            }}
            className={`rounded-md px-3 py-1.5 transition-colors ${tab === t ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}`}
          >
            {t === 'all' ? 'All ITFs' : t === 'leaderboard' ? 'Leaderboard' : 'Managed by you'}
          </button>
        ))}
      </div>

      {mine && account && etfs && etfs.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Stat label="ITFs you run" value={String(etfs.length)} />
          <Stat label="Assets under management" value={usd(totalAum)} />
          <Stat label="Fees earned to date" value={usd(totalEarned)} />
        </div>
      )}
      {mine && account && (
        <p className="text-sm text-muted-foreground">
          Investors see your track record on your{' '}
          <Link href={`/dashboard/managers/${account}`} className="text-brand underline underline-offset-2">
            public manager profile
          </Link>
          .
        </p>
      )}

      {!mine && owned.size > 0 && (
        <p className="text-sm text-muted-foreground">
          You own {owned.size} ITF{owned.size === 1 ? '' : 's'} worth{' '}
          <span className="font-mono font-medium tabular-nums text-foreground">{usd(ownedValue)}</span>.{' '}
          <Link href="/dashboard" className="text-brand underline underline-offset-2">
            See your portfolio
          </Link>
        </p>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}

      {mine && !account ? (
        <EmptyState title="Connect a wallet" body="Connect the wallet you launched ITFs with to see what they've earned." />
      ) : etfs && etfs.length === 0 ? (
        <EmptyState
          title={mine ? "You haven't launched an ITF yet" : 'No ITFs yet'}
          body="Pick a basket of stocks, set your fees, and earn a share of the fund for managing it."
          cta
        />
      ) : tab === 'leaderboard' && etfs ? (
        <Leaderboard etfs={etfs} history={history} you={account} />
      ) : !etfs ? (
        error ? (
          <Card className="py-10 text-center">
            <CardContent className="space-y-3">
              <p className="mx-auto max-w-md text-sm text-muted-foreground">
                Couldn&apos;t load ITFs from Base Sepolia. The network may be slow; try again in a moment.
              </p>
              <Button variant="outline" onClick={load} disabled={loading}>
                <RefreshCw className={`mr-1 h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Try again
              </Button>
            </CardContent>
          </Card>
        ) : (
          <ul aria-busy="true" aria-label="Loading ITFs" className="grid gap-x-8 gap-y-12 sm:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 3 }, (_, i) => (
              <li key={i} aria-hidden="true">
                <div className="aspect-square animate-pulse rounded-sm bg-secondary" />
                <div className="mt-4 h-8 w-2/3 animate-pulse rounded bg-secondary" />
                <div className="mt-2 h-4 w-full animate-pulse rounded bg-secondary" />
                <div className="mt-4 h-16 animate-pulse rounded bg-secondary" />
              </li>
            ))}
          </ul>
        )
      ) : (
        <ul className="grid gap-x-8 gap-y-12 sm:grid-cols-2 xl:grid-cols-3">
          {(etfs ?? []).map((e) => {
            const pos = owned.get(e.address.toLowerCase());
            return (
            <li key={e.address}>
              <Link href={`/dashboard/etfs/${e.address}`} className="group block">
                <FundCover
                  address={e.address}
                  src={e.coverUrl}
                  theme={coverTheme(e)}
                  symbol={e.symbol}
                  label={account && e.manager.toLowerCase() === account ? 'You manage this' : pos ? 'You own this' : undefined}
                  sizes="(min-width: 1280px) 30vw, (min-width: 640px) 45vw, 100vw"
                  className="transition-transform duration-500 group-hover:scale-[1.01]"
                />
                <div className="mt-4 flex items-baseline justify-between gap-3">
                  <span className="truncate font-display text-3xl leading-tight group-hover:text-brand">{e.name}</span>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">{e.symbol}</span>
                </div>
                {e.description && <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{e.description}</p>}
                <dl className="mt-4 grid grid-cols-3 gap-3 border-t border-foreground/15 pt-3 text-sm">
                  <Kv k="AUM" v={usd(e.totalValueUsd)} />
                  <Kv k="NAV" v={hasInvestors(e.totalShares) ? usd(e.navPerShare) : '—'} />
                  <Kv k="Fee / yr" v={bpsToPct(e.fees.managementFeeBps)} />
                  <Kv k="Entry · exit" v={`${bpsToPct(e.fees.entryFeeBps)} · ${bpsToPct(e.fees.exitFeeBps)}`} />
                  <Kv k="Stocks" v={String(e.assetCount)} />
                  <Kv k="Mgr earned" v={usd(e.managerFeesUsd)} />
                </dl>
                <div className="mt-3 flex min-h-8 items-center justify-between gap-3 border-t border-foreground/15 pt-3">
                  <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">NAV · 30 days</span>
                  <NavSparkline points={history?.[e.address.toLowerCase()]} days={30} />
                </div>
              </Link>
              {pos && (
                <p className="mt-3 flex items-baseline justify-between gap-3 rounded-sm bg-success/10 px-3 py-2 font-mono text-xs">
                  <span className="uppercase tracking-[0.06em] text-muted-foreground">You own</span>
                  <span className="font-medium tabular-nums">
                    {pos.shares.toLocaleString('en-US', { maximumFractionDigits: 4 })} {e.symbol} · {usd(pos.valueUsd)}
                  </span>
                </p>
              )}
              <p className="mt-3 font-mono text-[11px] text-muted-foreground">
                Managed by <ManagerName address={e.manager} you={account} />
              </p>
            </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Kv({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <dt className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">{k}</dt>
      <dd className="mt-0.5 font-mono font-medium tabular-nums">{v}</dd>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardContent>
        <p className="eyebrow">{label}</p>
        <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums">{value}</p>
      </CardContent>
    </Card>
  );
}

function EmptyState({ title, body, cta }: { title: string; body: string; cta?: boolean }) {
  return (
    <Card className="py-10 text-center">
      <CardContent className="space-y-3">
        <h3 className="text-lg font-semibold">{title}</h3>
        <p className="mx-auto max-w-md text-sm text-muted-foreground">{body}</p>
        {cta && (
          <Button asChild>
            <Link href="/dashboard/create">Launch an ITF</Link>
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
