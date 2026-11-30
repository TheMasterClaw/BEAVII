'use client';

import { useEffect, useMemo, useState } from 'react';
import { LineChart } from '@/components/charts/line-chart';
import { fmtUsd } from '@/components/charts/chart-utils';
import { bpsToPct, type EtfHolding } from '@/lib/etf-shared';
import type { ActivityEvent } from '@/lib/activity/store';

// ---------------------------------------------------------------- weight presets

/** Integer basis points that sum to exactly 10,000, proportional to `raw` (largest-remainder rounding). */
export function toBps(raw: number[]): number[] {
  const sum = raw.reduce((a, x) => a + Math.max(0, x), 0);
  if (!(sum > 0)) return raw.map(() => 0);
  const exact = raw.map((x) => (Math.max(0, x) / sum) * 10_000);
  const out = exact.map(Math.floor);
  let left = 10_000 - out.reduce((a, x) => a + x, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k][1]]++;
  return out;
}

export type PresetId = 'equal' | 'price' | 'current';

export const PRESETS: { id: PresetId; label: string; hint: string }[] = [
  { id: 'equal', label: 'Equal', hint: 'Same weight for every stock' },
  { id: 'price', label: 'Price-weighted', hint: 'Weight by share price, like the Dow' },
  { id: 'current', label: 'Current mix', hint: 'Lock in today’s actual weights (no trades on rebalance)' },
];

/**
 * Target weights (as editable "12.50" percent strings, keyed by token) for a preset, or null when the preset can't be
 * computed (a missing price, or nothing held yet for "current").
 */
export function presetWeights(id: PresetId, holdings: EtfHolding[]): Record<string, string> | null {
  if (!holdings.length) return null;
  let raw: number[];
  if (id === 'equal') raw = holdings.map(() => 1);
  else if (id === 'price') {
    if (holdings.some((h) => !(h.priceUsd && h.priceUsd > 0))) return null;
    raw = holdings.map((h) => h.priceUsd!);
  } else {
    raw = holdings.map((h) => h.valueUsd);
    if (!(raw.reduce((a, x) => a + x, 0) > 0)) return null;
  }
  const bps = toBps(raw);
  return Object.fromEntries(holdings.map((h, i) => [h.token, (bps[i] / 100).toFixed(2)]));
}

// ---------------------------------------------------------------- rebalance preview

export interface TradeRow {
  token: string;
  symbol: string;
  nowBps: number;
  targetBps: number;
  /** USD to buy (+) or sell (−) to reach the target. */
  tradeUsd: number;
  /** Token units to buy (+) or sell (−), at the onchain price. */
  units: number | null;
}

/**
 * What StockBasketVault.rebalance() would trade: it values the fund as the sum of its holdings at the exchange price
 * and moves each one to total × target weight. Inactive (target 0) assets are sold out.
 */
export function planRebalance(holdings: EtfHolding[], targetBps: Record<string, number>): { rows: TradeRow[]; totalUsd: number; turnoverUsd: number } {
  const totalUsd = holdings.reduce((a, h) => a + h.valueUsd, 0);
  const rows = holdings.map((h) => {
    const target = targetBps[h.token] ?? 0;
    const tradeUsd = (totalUsd * target) / 10_000 - h.valueUsd;
    return {
      token: h.token,
      symbol: h.symbol,
      nowBps: totalUsd > 0 ? Math.round((h.valueUsd / totalUsd) * 10_000) : 0,
      targetBps: target,
      tradeUsd,
      units: h.priceUsd && h.priceUsd > 0 ? tradeUsd / h.priceUsd : null,
    };
  });
  rows.sort((a, b) => Math.abs(b.tradeUsd) - Math.abs(a.tradeUsd));
  return { rows, totalUsd, turnoverUsd: rows.reduce((a, r) => a + Math.max(0, r.tradeUsd), 0) };
}

const DUST_USD = 0.01;

export function RebalancePreview({ holdings, targetBps, draft }: { holdings: EtfHolding[]; targetBps: Record<string, number>; draft: boolean }) {
  const plan = useMemo(() => planRebalance(holdings, targetBps), [holdings, targetBps]);
  if (!(plan.totalUsd > 0)) {
    return <p className="text-sm text-muted-foreground">Nothing to rebalance until someone invests.</p>;
  }
  const moving = plan.rows.filter((r) => Math.abs(r.tradeUsd) >= DUST_USD);
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">
        {draft ? 'With the weights you’re editing (not saved yet), ' : 'With the saved weights, '}
        a rebalance would trade{' '}
        <span className="font-mono text-foreground tabular-nums">{fmtUsd(plan.turnoverUsd, 2)}</span> of the fund&apos;s{' '}
        <span className="font-mono text-foreground tabular-nums">{fmtUsd(plan.totalUsd, 2)}</span>
        {plan.totalUsd > 0 && ` (${((plan.turnoverUsd / plan.totalUsd) * 100).toFixed(1)}%)`}. It trades at NAV, so the fund&apos;s value doesn&apos;t change.
      </p>
      {moving.length === 0 ? (
        <p className="text-sm">Already on target. Nothing would trade.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground">
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">Stock</th>
                <th className="py-2 pr-4 text-right font-medium">Now</th>
                <th className="py-2 pr-4 text-right font-medium">Target</th>
                <th className="py-2 pr-4 text-right font-medium">Trade</th>
                <th className="py-2 text-right font-medium">Units</th>
              </tr>
            </thead>
            <tbody>
              {plan.rows.map((r) => {
                const dust = Math.abs(r.tradeUsd) < DUST_USD;
                return (
                  <tr key={r.token} className="border-b border-foreground/10 last:border-0">
                    <td className="py-2 pr-4 font-medium">{r.symbol}</td>
                    <td className="py-2 pr-4 text-right font-mono tabular-nums">{bpsToPct(r.nowBps)}</td>
                    <td className="py-2 pr-4 text-right font-mono tabular-nums">{bpsToPct(r.targetBps)}</td>
                    <td className={`py-2 pr-4 text-right font-mono tabular-nums ${dust ? 'text-muted-foreground' : r.tradeUsd > 0 ? 'text-success' : 'text-destructive'}`}>
                      {dust ? '—' : `${r.tradeUsd > 0 ? 'Buy' : 'Sell'} ${fmtUsd(Math.abs(r.tradeUsd), 2)}`}
                    </td>
                    <td className="py-2 text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {dust || r.units == null ? '' : `${r.units > 0 ? '+' : '−'}${Math.abs(r.units).toLocaleString('en-US', { maximumFractionDigits: 4 })}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- fee earnings history

type FeeState = { enabled: boolean; events: ActivityEvent[] } | null;

/** Cumulative manager fee earnings (the manager's share of every fee payment), oldest first. */
export function cumulativeEarnings(events: ActivityEvent[]) {
  const asc = [...events].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  let run = 0;
  const by = { management: 0, entry: 0, exit: 0 } as Record<string, number>;
  const points = asc.map((e) => {
    run += e.usd ?? 0;
    by[e.detail ?? 'management'] = (by[e.detail ?? 'management'] ?? 0) + (e.usd ?? 0);
    return { t: e.t, v: run };
  });
  return { points, total: run, by };
}

export function FeeEarnings({ etf, earnedOnchainUsd }: { etf: string; earnedOnchainUsd: number }) {
  const [state, setState] = useState<FeeState>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/activity?etf=${etf}&kind=fee&limit=1000`)
      .then((r) => (r.ok ? (r.json() as Promise<FeeState>) : null))
      .catch(() => null)
      .then((b) => !cancelled && setState(b ?? { enabled: false, events: [] }));
    return () => {
      cancelled = true;
    };
  }, [etf]);

  const { points, total, by } = useMemo(() => cumulativeEarnings(state?.events ?? []), [state]);
  if (!state) return <div className="h-40 animate-pulse rounded bg-muted" />;
  if (!state.enabled) return <p className="text-sm text-muted-foreground">Earnings history needs the activity database on this server.</p>;
  if (points.length < 2) return <p className="text-sm text-muted-foreground">Earnings history fills in as fees are paid.</p>;

  // A gap means fees were paid before this server started recording (run scripts/backfill-activity.ts to fill it).
  const coverage = earnedOnchainUsd > 0 ? total / earnedOnchainUsd : 1;
  const series = [{ t: points[0].t - 1, v: 0 }, ...points];
  return (
    <div className="space-y-3">
      <LineChart
        series={[{ id: 'earned', name: 'Earned', color: 'var(--viz-1)', points: series }]}
        label={`Cumulative manager fee earnings, ${fmtUsd(total, 2)} recorded`}
        formatY={(v) => fmtUsd(v, v < 10 ? 2 : 0)}
        height={180}
      />
      <dl className="flex flex-wrap gap-x-6 gap-y-1 font-mono text-xs text-muted-foreground">
        {(['management', 'entry', 'exit'] as const).map((k) => (
          <div key={k} className="flex gap-1.5">
            <dt className="capitalize">{k}</dt>
            <dd className="text-foreground tabular-nums">{fmtUsd(by[k] ?? 0, 2)}</dd>
          </div>
        ))}
      </dl>
      {coverage < 0.99 && (
        <p className="text-xs text-muted-foreground">
          The chart covers {fmtUsd(total, 2)} of the {fmtUsd(earnedOnchainUsd, 2)} earned onchain; older payments predate the activity log.
        </p>
      )}
    </div>
  );
}
