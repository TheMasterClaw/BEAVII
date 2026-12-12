'use client';

import { useMemo, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { coverFor, coverTheme } from '@/components/FundCover';
import { ManagerName } from '@/components/social/manager-name';
import { fmtPct } from '@/components/charts/chart-utils';
import type { NavPointDto } from '@/components/charts/nav-history';
import { bpsToPct, hasInvestors, type EtfSummary } from '@/lib/etf-shared';

const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 });

type SortKey = 'return' | 'aum' | 'earned';
const PERIODS = [7, 30] as const;
type Period = (typeof PERIODS)[number];

/** NAV return over the last `days`, from the first point inside the window to the latest. Null without 2 points. */
export function periodReturn(points: NavPointDto[] | undefined, days: number, now = Date.now() / 1000): number | null {
  if (!points?.length) return null;
  const inWindow = points.filter((p) => p.t >= now - days * 86_400);
  if (inWindow.length < 2) return null;
  const first = inWindow[0].nav;
  const last = inWindow[inWindow.length - 1].nav;
  return first > 0 ? (last / first - 1) * 100 : null;
}

type Row = { etf: EtfSummary; ret: number | null };

/** Ranked, ruled table of ITFs. Returns come from NAV history; ITFs without enough history rank last. */
export function Leaderboard({ etfs, history, you, hideManager }: { etfs: EtfSummary[]; history: Record<string, NavPointDto[]> | null; you?: string; hideManager?: boolean }) {
  const [sort, setSort] = useState<SortKey>('return');
  const [period, setPeriod] = useState<Period>(30);

  const rows: Row[] = useMemo(() => {
    const out = etfs.map((etf) => ({ etf, ret: hasInvestors(etf.totalShares) ? periodReturn(history?.[etf.address.toLowerCase()], period) : null }));
    const val = (r: Row) => (sort === 'return' ? r.ret : sort === 'aum' ? r.etf.totalValueUsd : r.etf.managerFeesUsd);
    return out.sort((a, b) => {
      const x = val(a);
      const y = val(b);
      if (x == null && y == null) return b.etf.totalValueUsd - a.etf.totalValueUsd;
      if (x == null) return 1;
      if (y == null) return -1;
      return y - x;
    });
  }, [etfs, history, sort, period]);

  const btn = (active: boolean) =>
    `rounded-md px-2.5 py-1 transition-colors ${active ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}`;

  return (
    <section aria-label="ITF leaderboard" className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 font-mono text-xs">
        <span className="eyebrow">Rank by</span>
        <div className="inline-flex rounded-lg border bg-card p-1" role="group" aria-label="Rank by">
          {(
            [
              ['return', 'Return'],
              ['aum', 'AUM'],
              ['earned', 'Fees earned'],
            ] as const
          ).map(([k, label]) => (
            <button key={k} type="button" aria-pressed={sort === k} className={btn(sort === k)} onClick={() => setSort(k)}>
              {label}
            </button>
          ))}
        </div>
        <div className="inline-flex rounded-lg border bg-card p-1" role="group" aria-label="Return period">
          {PERIODS.map((p) => (
            <button key={p} type="button" aria-pressed={period === p} className={btn(period === p)} onClick={() => setPeriod(p)}>
              {p}d
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b-2 border-foreground text-left font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground">
            <tr>
              <th className="py-2 pr-3 font-medium">#</th>
              <th className="py-2 pr-4 font-medium">ITF</th>
              {!hideManager && <th className="py-2 pr-4 font-medium">Manager</th>}
              <th className="py-2 pr-4 text-right font-medium">{period}d return</th>
              <th className="py-2 pr-4 text-right font-medium">AUM</th>
              <th className="py-2 pr-4 text-right font-medium">Fee / yr</th>
              <th className="py-2 text-right font-medium">Mgr earned</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ etf, ret }, i) => (
              <tr key={etf.address} className="border-b border-foreground/10 last:border-0">
                <td className="py-3 pr-3 font-mono text-xs text-brand tabular-nums">{String(i + 1).padStart(2, '0')}</td>
                <td className="py-3 pr-4">
                  <Link href={`/dashboard/etfs/${etf.address}`} className="group flex items-center gap-3">
                    <Image src={etf.coverUrl || coverFor(etf.address, coverTheme(etf)).src} alt="" width={36} height={36} sizes="36px" unoptimized={Boolean(etf.coverUrl)} className="h-9 w-9 shrink-0 rounded-[2px] object-cover" />
                    <span className="min-w-0">
                      <span className="block truncate font-display text-xl leading-tight group-hover:text-brand">{etf.name}</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {etf.symbol} · {etf.assetCount} stocks
                      </span>
                    </span>
                  </Link>
                </td>
                {!hideManager && (
                  <td className="py-3 pr-4 text-xs">
                    <ManagerName address={etf.manager} you={you} />
                  </td>
                )}
                <td className={`py-3 pr-4 text-right font-mono tabular-nums ${ret == null ? 'text-muted-foreground' : ret > 0 ? 'text-success' : ret < 0 ? 'text-destructive' : ''}`}>
                  {ret == null ? (history ? '—' : '…') : fmtPct(ret, 2)}
                </td>
                <td className="py-3 pr-4 text-right font-mono tabular-nums">{usd(etf.totalValueUsd)}</td>
                <td className="py-3 pr-4 text-right font-mono tabular-nums">{bpsToPct(etf.fees.managementFeeBps)}</td>
                <td className="py-3 text-right font-mono tabular-nums">{usd(etf.managerFeesUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Return is the change in NAV per share over the period, after fees. ITFs with less than two price points in the period show “—”.
      </p>
    </section>
  );
}
