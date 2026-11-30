'use client';

import { use, useEffect, useState } from 'react';
import Link from 'next/link';
import { BadgeCheck, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SectionHead } from '@/components/ui/section-head';
import { Leaderboard } from '@/components/etf/leaderboard';
import { ActivityFeed } from '@/components/activity/activity-feed';
import { useNavHistoryBatched } from '@/components/charts/sparkline';
import { shortAddress } from '@/components/social/manager-name';
import { useInjectedWallet } from '@/hooks/use-injected-wallet';
import { explorerUrl } from '@/config/base-sepolia';
import type { EtfSummary } from '@/lib/etf-shared';

const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 });

type Profile = {
  address: string;
  x: { username: string; name: string; verifiedAt: string } | null;
  etfs: EtfSummary[];
  totals: { etfs: number; aumUsd: number; feesEarnedUsd: number; firstLaunch: number | null };
};

export default function ManagerProfilePage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = use(params);
  const { account } = useInjectedWallet();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProfile(null);
    setError(null);
    fetch(`/api/managers/${address}`, { cache: 'no-store' })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.error);
        if (!cancelled) setProfile(body);
      })
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [address]);

  const history = useNavHistoryBatched((profile?.etfs ?? []).map((e) => e.address), 30);
  const isYou = Boolean(account && profile && account === profile.address.toLowerCase());
  const etfNames = Object.fromEntries((profile?.etfs ?? []).map((e) => [e.address.toLowerCase(), e.name]));

  if (error) {
    return (
      <div className="space-y-4">
        <h1 className="text-5xl">Manager not found</h1>
        <p className="text-muted-foreground">{error}</p>
        <Button variant="outline" asChild>
          <Link href="/dashboard/etfs">Back to ITFs</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-12">
      <header className="space-y-3">
        <Link href="/dashboard/etfs?tab=leaderboard" className="text-sm text-muted-foreground hover:underline">
          ← ITFs
        </Link>
        <p className="eyebrow">Manager{isYou && ' · this is you'}</p>
        <h1 className="break-words text-5xl leading-[0.95] sm:text-6xl">
          {profile ? profile.x?.name || shortAddress(profile.address) : <span className="inline-block h-14 w-72 animate-pulse rounded bg-muted align-middle" />}
        </h1>
        {profile && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            {profile.x ? (
              <a href={`https://x.com/${profile.x.username}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium hover:text-brand">
                @{profile.x.username}
                <BadgeCheck className="h-4 w-4 text-brand" aria-hidden />
                <span className="sr-only">verified X account</span>
              </a>
            ) : (
              <span className="text-muted-foreground">
                Not verified with X
                {isYou && (
                  <>
                    {' · '}
                    <Link href="/verify" className="text-brand underline underline-offset-2">
                      Link your X account
                    </Link>
                  </>
                )}
              </span>
            )}
            <a href={explorerUrl(profile.address)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground hover:text-foreground">
              {profile.address} <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        )}
      </header>

      <dl className="grid grid-cols-2 gap-x-8 gap-y-6 border-y border-foreground/15 py-6 lg:grid-cols-4">
        <Stat label="ITFs run" value={profile ? String(profile.totals.etfs) : null} />
        <Stat label="Assets under management" value={profile ? usd(profile.totals.aumUsd) : null} />
        <Stat label="Fees earned to date" value={profile ? usd(profile.totals.feesEarnedUsd) : null} />
        <Stat
          label="Managing since"
          value={profile ? (profile.totals.firstLaunch ? new Date(profile.totals.firstLaunch * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—') : null}
        />
      </dl>

      <section className="space-y-6">
        <SectionHead n="01" title="Funds" />
        {!profile ? (
          <div className="h-24 animate-pulse rounded bg-muted" />
        ) : profile.etfs.length ? (
          <Leaderboard etfs={profile.etfs} history={history} you={account} hideManager />
        ) : (
          <p className="text-muted-foreground">
            {isYou ? (
              <>
                You haven&apos;t launched an ITF yet.{' '}
                <Link href="/dashboard/create" className="text-brand underline underline-offset-2">
                  Launch one
                </Link>
                .
              </>
            ) : (
              'This wallet doesn’t manage any ITFs.'
            )}
          </p>
        )}
      </section>

      <section className="space-y-6">
        <SectionHead n="02" title="Activity" />
        {profile && (
          <ActivityFeed
            etfs={profile.etfs.map((e) => e.address)}
            etfNames={etfNames}
            you={account}
            limit={30}
            empty="Nothing recorded for these ITFs yet."
          />
        )}
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <dt className="eyebrow">{label}</dt>
      <dd className="mt-2 font-display text-4xl tabular-nums">{value ?? <span className="inline-block h-9 w-24 animate-pulse rounded bg-muted align-middle" />}</dd>
    </div>
  );
}
