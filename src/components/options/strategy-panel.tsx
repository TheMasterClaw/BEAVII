'use client';

import { useMemo, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PayoffChart } from '@/components/options/payoff-chart';
import {
  STRATEGIES,
  YEAR_SECONDS,
  buildStrategy,
  expectedMove,
  greeks,
  quoteOption,
  strategyStats,
  type Leg,
  type OptionParams,
  type StrategyKey,
} from '@/lib/options-math';

interface Props {
  symbol: string;
  spot: number;
  vol: number;
  expiry: number;
  now: number;
  strikes: number[];
  params: OptionParams;
  /** Load one leg into the trade ticket (long, from the pool) or the order book (short or uncapped call). */
  onPickLeg: (leg: Leg) => void;
}

const usd = (n: number) => (Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }) : 'Unlimited');
const pct = (n: number) => `${(n * 100).toFixed(0)}%`;

/** Preset strategies with payoff, probability of profit, max profit/loss, breakevens and net Greeks. */
export function StrategyPanel({ symbol, spot, vol, expiry, now, strikes, params, onPickLeg }: Props) {
  const [key, setKey] = useState<StrategyKey>('long-call');
  const [size, setSize] = useState('0.1');
  const sizeNum = Math.max(Number(size) || 0, 0);
  const secs = Math.max(expiry - now, 0);
  const t = secs / YEAR_SECONDS;

  const legs = useMemo(
    () =>
      buildStrategy(key, strikes, spot, sizeNum, (isCall, k, side) => {
        const q = quoteOption(isCall, spot, k, vol, secs, params);
        // Longs pay the ask; shorts are written on the order book, shown here at the pool's bid as a guide price.
        return side === 'long' ? q.ask : q.bid;
      }),
    [key, strikes, spot, sizeNum, vol, secs, params],
  );
  const stats = useMemo(() => (sizeNum > 0 && legs.length ? strategyStats(legs, spot, vol, t, params.riskFreeRate) : null), [legs, spot, vol, t, params, sizeNum]);
  const net = legs.reduce((s, l) => s + (l.side === 'long' ? -1 : 1) * l.premium * l.size, 0);
  const g = legs.reduce(
    (acc, l) => {
      const x = greeks(l.isCall, spot, l.strike, vol, t, params.riskFreeRate);
      const m = (l.side === 'long' ? 1 : -1) * l.size;
      return { delta: acc.delta + x.delta * m, gamma: acc.gamma + x.gamma * m, theta: acc.theta + x.theta * m, vega: acc.vega + x.vega * m };
    },
    { delta: 0, gamma: 0, theta: 0, vega: 0 },
  );
  const em = expectedMove(spot, vol, t);
  const meta = STRATEGIES[key];

  return (
    <Card>
      <CardHeader className="gap-3">
        <CardTitle className="text-base">Strategy builder</CardTitle>
        <CardDescription>
          Pick a strategy to see its P&amp;L at expiry, probability of profit and risk before you trade. Prices are estimates
          from the pool model; short legs trade on the order book at whatever price you set.
        </CardDescription>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Strategy">
          {(Object.keys(STRATEGIES) as StrategyKey[]).map((k) => (
            <Button key={k} size="sm" variant={key === k ? 'default' : 'outline'} onClick={() => setKey(k)}>
              {STRATEGIES[k].name}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="grid gap-6 lg:grid-cols-5">
        <div className="space-y-4 lg:col-span-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{meta.outlook}</Badge>
            <Badge variant={meta.risk === 'defined' ? 'secondary' : 'destructive'}>{meta.risk === 'defined' ? 'Defined risk' : 'Undefined risk'}</Badge>
          </div>
          <p className="text-sm text-muted-foreground">{meta.summary}</p>
          <div className="space-y-1">
            <Label htmlFor="strat-size">Size per leg (shares)</Label>
            <Input id="strat-size" inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value.replace(/[^0-9.]/g, ''))} className="max-w-32" />
          </div>
          <table className="w-full text-sm tabular-nums">
            <thead className="text-left font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
              <tr className="border-b">
                <th className="py-1 font-medium">Leg</th>
                <th className="py-1 text-right font-medium">Est. price</th>
                <th className="py-1 text-right font-medium">Where</th>
              </tr>
            </thead>
            <tbody>
              {legs.map((l, i) => (
                <tr key={i} className="border-b last:border-0">
                  <td className="py-1.5">
                    <span className={l.side === 'long' ? 'text-success' : 'text-destructive'}>{l.side === 'long' ? 'Buy' : 'Sell'}</span>{' '}
                    {symbol} {l.strike} {l.isCall ? 'call' : 'put'}
                  </td>
                  <td className="py-1.5 text-right">{usd(l.premium * l.size)}</td>
                  <td className="py-1.5 text-right">
                    <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => onPickLeg(l)}>
                      {l.side === 'long' && l.capped ? 'Pool →' : 'Book →'}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {stats && (
            <dl className="grid grid-cols-2 gap-y-1.5 text-sm tabular-nums">
              <dt className="text-muted-foreground">{net >= 0 ? 'Net credit' : 'Net debit'}</dt>
              <dd className="text-right">{usd(Math.abs(net))}</dd>
              <dt className="text-muted-foreground">Max profit</dt>
              <dd className="text-right text-success">{usd(stats.maxProfit)}</dd>
              <dt className="text-muted-foreground">Max loss</dt>
              <dd className="text-right text-destructive">{Number.isFinite(stats.maxLoss) ? `−${usd(stats.maxLoss)}` : 'Unlimited'}</dd>
              <dt className="text-muted-foreground">Breakeven{stats.breakevens.length > 1 ? 's' : ''}</dt>
              <dd className="text-right">{stats.breakevens.map((b) => usd(b)).join(' / ') || '—'}</dd>
              <dt className="text-muted-foreground">Probability of profit</dt>
              <dd className="text-right font-medium">{pct(stats.pop)}</dd>
              <dt className="text-muted-foreground">Expected move</dt>
              <dd className="text-right">±{usd(em)} ({usd(spot - em)}–{usd(spot + em)})</dd>
              <dt className="text-muted-foreground">Delta / Theta</dt>
              <dd className="text-right">
                {g.delta.toFixed(3)} / {usd(g.theta)}/day
              </dd>
              <dt className="text-muted-foreground">Gamma / Vega</dt>
              <dd className="text-right">
                {g.gamma.toFixed(4)} / {usd(g.vega)}
              </dd>
            </dl>
          )}
        </div>
        <div className="lg:col-span-3">
          {stats && (
            <PayoffChart
              curve={stats.curve}
              spot={spot}
              breakevens={stats.breakevens}
              moveRange={[spot - em, spot + em]}
              label={`${meta.name} on ${symbol}: profit and loss at expiry across stock prices`}
            />
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            Probability of profit uses the same volatility as the prices (a model estimate, not a promise). Pool calls pay at
            most their strike; when a strategy sells a call, its calls come from the order book so the risk stays defined.
            Legs trade one at a time.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
