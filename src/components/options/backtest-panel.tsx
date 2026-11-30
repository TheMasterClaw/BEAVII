'use client';

import { useEffect, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { LineChart } from '@/components/charts/line-chart';
import { VIZ_SLOTS } from '@/components/charts/chart-utils';
import { STRATEGIES, type StrategyKey } from '@/lib/options-math';

interface BacktestResponse {
  error?: string;
  trades: { entryTime: number; exitTime: number; entryPrice: number; exitPrice: number; strikes: string; vol: number; fees: number; pnl: number }[];
  totalPnl: number;
  winRate: number;
  avgPnl: number;
  avgWin: number;
  avgLoss: number;
  maxDrawdown: number;
  best: number;
  worst: number;
  avgCapital: number;
  equity: { t: number; v: number }[];
}

const usd = (n: number) => `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })}`;
const day = (t: number) => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Run a strategy every Friday over the past year of the stock's real prices, priced and charged like live trading. */
export function BacktestPanel({ symbol, testSymbol }: { symbol: string; testSymbol: string }) {
  const [strategy, setStrategy] = useState<StrategyKey>('long-call');
  const [weeks, setWeeks] = useState(1);
  const [data, setData] = useState<BacktestResponse | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let stale = false;
    setLoading(true);
    fetch(`/api/options/backtest?symbol=${encodeURIComponent(symbol)}&strategy=${strategy}&weeks=${weeks}&size=1`)
      .then((r) => r.json())
      .then((j) => !stale && setData(j))
      .catch(() => !stale && setData(null))
      .finally(() => !stale && setLoading(false));
    return () => {
      stale = true;
    };
  }, [symbol, strategy, weeks]);

  const ok = data && !data.error && data.trades?.length > 0;
  return (
    <Card>
      <CardHeader className="gap-3">
        <CardTitle className="text-base">Backtest</CardTitle>
        <CardDescription>
          Opens the strategy on {testSymbol} every Friday over the past year of real closing prices, prices it the way this
          app does today (Black-Scholes at the trailing 30-day realised vol × 1.1, the pool spread and platform fees), and holds
          it to expiry. Per 1 share per leg. Past results don&apos;t predict future ones.
        </CardDescription>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Strategy to backtest">
          {(Object.keys(STRATEGIES) as StrategyKey[]).map((k) => (
            <Button key={k} size="sm" variant={strategy === k ? 'default' : 'outline'} onClick={() => setStrategy(k)}>
              {STRATEGIES[k].name}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Days to expiry">
          <span className="mr-1 text-xs text-muted-foreground">Hold</span>
          {[1, 2, 3, 4].map((w) => (
            <Button key={w} size="sm" variant={weeks === w ? 'default' : 'ghost'} onClick={() => setWeeks(w)}>
              {w} week{w > 1 ? 's' : ''}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        {loading && !data && <p className="text-sm text-muted-foreground">Running…</p>}
        {data?.error && <p className="text-sm text-destructive">{data.error}</p>}
        {data && !data.error && !data.trades?.length && <p className="text-sm text-muted-foreground">Not enough price history to backtest.</p>}
        {ok && (
          <div className={`grid gap-6 lg:grid-cols-5 ${loading ? 'opacity-60' : ''}`}>
            <dl className="grid grid-cols-2 content-start gap-y-1.5 text-sm tabular-nums lg:col-span-2">
              <dt className="text-muted-foreground">Total P&amp;L</dt>
              <dd className={`text-right font-medium ${data.totalPnl >= 0 ? 'text-success' : 'text-destructive'}`}>{usd(data.totalPnl)}</dd>
              <dt className="text-muted-foreground">Trades</dt>
              <dd className="text-right">{data.trades.length}</dd>
              <dt className="text-muted-foreground">Win rate</dt>
              <dd className="text-right">{(data.winRate * 100).toFixed(0)}%</dd>
              <dt className="text-muted-foreground">Average trade</dt>
              <dd className="text-right">{usd(data.avgPnl)}</dd>
              <dt className="text-muted-foreground">Average win / loss</dt>
              <dd className="text-right">
                {usd(data.avgWin)} / {usd(data.avgLoss)}
              </dd>
              <dt className="text-muted-foreground">Best / worst</dt>
              <dd className="text-right">
                {usd(data.best)} / {usd(data.worst)}
              </dd>
              <dt className="text-muted-foreground">Max drawdown</dt>
              <dd className="text-right text-destructive">{usd(-data.maxDrawdown)}</dd>
              <dt className="text-muted-foreground">Avg capital at risk</dt>
              <dd className="text-right">{usd(data.avgCapital)}</dd>
              <dt className="text-muted-foreground">Return on risk / trade</dt>
              <dd className="text-right">{data.avgCapital ? `${((data.avgPnl / data.avgCapital) * 100).toFixed(1)}%` : '—'}</dd>
            </dl>
            <div className="lg:col-span-3">
              <LineChart
                series={[{ id: 'equity', name: 'Cumulative P&L', color: VIZ_SLOTS[0], points: data.equity }]}
                label={`Cumulative profit and loss of ${STRATEGIES[strategy].name} on ${testSymbol}, one trade per week`}
                formatY={usd}
                baseline={0}
                height={200}
              />
              <details className="mt-3 text-xs">
                <summary className="cursor-pointer text-muted-foreground">Every trade</summary>
                <table className="mt-2 w-full tabular-nums">
                  <thead className="text-left text-muted-foreground">
                    <tr>
                      <th className="py-1 font-medium">Opened</th>
                      <th className="py-1 font-medium">Legs</th>
                      <th className="py-1 text-right font-medium">Price in → out</th>
                      <th className="py-1 text-right font-medium">P&amp;L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.trades.map((t) => (
                      <tr key={t.entryTime} className="border-t">
                        <td className="py-1">{day(t.entryTime)}</td>
                        <td className="py-1 font-mono">{t.strikes}</td>
                        <td className="py-1 text-right">
                          {usd(t.entryPrice)} → {usd(t.exitPrice)}
                        </td>
                        <td className={`py-1 text-right ${t.pnl >= 0 ? 'text-success' : 'text-destructive'}`}>{usd(t.pnl)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
