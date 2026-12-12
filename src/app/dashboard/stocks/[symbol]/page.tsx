'use client';

import { use, useEffect, useState } from 'react';
import Link from 'next/link';
import { Droplets, ExternalLink, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { SectionHead } from '@/components/ui/section-head';
import { LineChart } from '@/components/charts/line-chart';
import { fmtPct, fmtUsd, fmtUsdCompact } from '@/components/charts/chart-utils';
import { ManagerName } from '@/components/social/manager-name';
import { CASH_TOKEN, explorerUrl, HAS_DESK, type TestStock } from '@/config/base-sepolia';
import { TradePanel } from '@/components/stocks/trade-panel';
import { bpsToPct, type EtfSummary } from '@/lib/etf-shared';
import { formatAge } from '@/lib/utils';
import { txErrorMessage, useInjectedWallet } from '@/hooks/use-injected-wallet';

type Range = '1d' | '1w' | '1mo' | '3mo' | '1y';
const RANGES: { id: Range; label: string }[] = [
  { id: '1d', label: '1D' },
  { id: '1w', label: '1W' },
  { id: '1mo', label: '1M' },
  { id: '3mo', label: '3M' },
  { id: '1y', label: '1Y' },
];

type Detail = {
  stock: TestStock;
  onchain: { listed: boolean; price: number | null; ageSec: number | null } | null;
  history: {
    range: Range;
    ticker: string;
    points: { t: number; v: number }[];
    /** USD traded per point (intraday ranges only). */
    volume: { t: number; v: number }[];
    volume24h: number | null;
    source: 'dex' | 'yahoo' | null;
    venue: string | null;
    pool: string | null;
    error: string | null;
  };
  holders: { etf: EtfSummary; targetWeightBps: number; balance: number; active: boolean }[] | null;
};

const usd = (n: number | null | undefined, digits = 2) => (n == null ? '—' : fmtUsd(n, digits));

// Intraday axes are in New York time, the clock the underlying market runs on.
const etTime = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const etDay = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'America/New_York' });
const etLong = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short' });
const INTRADAY_AXIS: Partial<Record<Range, (t: number) => string>> = {
  '1d': (t) => etTime.format(t * 1000),
  '1w': (t) => etDay.format(t * 1000),
};

export default function StockDetailPage({ params }: { params: Promise<{ symbol: string }> }) {
  const { symbol } = use(params);
  const { account, connect } = useInjectedWallet();
  const [range, setRange] = useState<Range>('1d');
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drip, setDrip] = useState<{ kind: 'ok' | 'err'; msg: string; tx?: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/stocks/${encodeURIComponent(symbol)}?range=${range}`)
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.error);
        if (!cancelled) setData(body);
      })
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [symbol, range]);

  const getTokens = async () => {
    if (!data) return;
    if (!account) return connect();
    setBusy(true);
    setDrip(null);
    try {
      const res = await fetch('/api/stocks/faucet', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: account, stock: data.stock.symbol }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      setDrip({ kind: 'ok', msg: `1,000 tUSDC and about $250 of ${data.stock.testSymbol} are on the way.`, tx: body.txHashes?.[0] });
    } catch (e) {
      setDrip({ kind: 'err', msg: txErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  if (error && !data) {
    return (
      <div className="space-y-4">
        <h1 className="text-5xl">Stock not found</h1>
        <p className="text-muted-foreground">{error}</p>
        <Button variant="outline" asChild>
          <Link href="/dashboard/stocks">Back to Tokenized Stocks</Link>
        </Button>
      </div>
    );
  }

  const s = data?.stock;
  const pts = data?.history.points ?? [];
  const change = pts.length > 1 ? (pts[pts.length - 1].v / pts[0].v - 1) * 100 : null;
  const vol = data?.history.volume ?? [];
  const intraday = range === '1d' || range === '1w';
  const onDex = data?.history.source === 'dex';
  const holders = data?.holders ?? null;
  const heldValue = holders && data?.onchain?.price ? holders.reduce((a, h) => a + h.balance * data.onchain!.price!, 0) : null;

  return (
    <div className="space-y-12">
      <header className="space-y-3">
        <Link href="/dashboard/stocks" className="text-sm text-muted-foreground hover:underline">
          ← Tokenized Stocks
        </Link>
        <div className="flex items-start gap-4">
          {s?.iconUrl && <img src={s.iconUrl} alt="" width={56} height={56} className="mt-2 h-14 w-14 shrink-0 rounded-full" />}
          <div className="min-w-0">
            <p className="eyebrow">{s?.kind === 'crypto' ? 'Crypto' : 'Tokenized stock'}</p>
            <h1 className="break-words text-5xl leading-[0.95] sm:text-6xl">{s?.name ?? <span className="inline-block h-14 w-72 animate-pulse rounded bg-muted align-middle" />}</h1>
            {s && (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                <Badge variant="outline" className="font-mono">{s.testSymbol}</Badge>
                {s.mainnetAddress && <span className="text-muted-foreground">mirrors {s.symbol} on Base</span>}
                {s.isin && <span className="font-mono text-xs text-muted-foreground">ISIN {s.isin}</span>}
                {data?.onchain && !data.onchain.listed && <Badge variant="destructive">Not listed on the exchange</Badge>}
                <a href={explorerUrl(s.address, 'token')} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground hover:text-foreground">
                  token <ExternalLink className="h-3 w-3" />
                </a>
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2 pt-2">
          {s && data?.onchain?.listed !== false && (
            <Button size="sm" asChild>
              <Link href={`/dashboard/create?stock=${encodeURIComponent(s.symbol)}`}>
                <Plus className="mr-1 h-4 w-4" /> Launch an ITF with {s.symbol}
              </Link>
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={!s || busy} onClick={getTokens}>
            <Droplets className="mr-1 h-4 w-4" /> {busy ? 'Minting…' : account ? `Get ~$250 of ${s?.testSymbol ?? ''}` : 'Log in to get test tokens'}
          </Button>
        </div>
        {drip && (
          <p role="status" className={`text-sm ${drip.kind === 'ok' ? 'text-success' : 'text-destructive'}`}>
            {drip.msg}
            {drip.tx && (
              <a className="ml-2 underline" href={explorerUrl(drip.tx, 'tx')} target="_blank" rel="noreferrer">
                View transaction
              </a>
            )}
          </p>
        )}
      </header>

      <dl className="grid grid-cols-2 gap-x-8 gap-y-6 border-y border-foreground/15 py-6 lg:grid-cols-5">
        <Stat label="Onchain price" value={data ? usd(data.onchain?.price) : null} sub={data?.onchain?.ageSec != null ? `updated ${formatAge(data.onchain.ageSec)} ago` : 'what ITFs trade at'} />
        <Stat
          label={`${onDex ? 'Base market' : 'Underlying'} · ${RANGES.find((r) => r.id === range)!.label}`}
          value={data ? (pts.length ? usd(pts[pts.length - 1].v) : '—') : null}
          sub={change != null ? `${fmtPct(change, 2)} · ${data?.history.ticker}` : data?.history.ticker}
          tone={change == null ? undefined : change >= 0 ? 'up' : 'down'}
        />
        <Stat
          label="24h volume"
          value={data ? (data.history.volume24h != null ? fmtUsdCompact(data.history.volume24h) : intraday ? '—' : 'pick 1D') : null}
          sub={data?.history.volume24h != null ? (onDex ? 'traded on Base, 24/7' : 'underlying, extended hours') : undefined}
        />
        <Stat label="Held by" value={data ? (holders ? `${holders.length} ITF${holders.length === 1 ? '' : 's'}` : '—') : null} />
        <Stat label="Value inside ITFs" value={data ? usd(heldValue, 0) : null} sub="at the onchain price" />
      </dl>

      {HAS_DESK && s && !s.imported && data?.onchain?.listed !== false && (
        <section className="space-y-6">
          <SectionHead n="01" title="Trade" />
          <div className="grid gap-8 lg:grid-cols-[minmax(0,26rem)_1fr]">
            <TradePanel stock={s} />
            <div className="space-y-3 text-sm text-muted-foreground">
              <p>
                Buy {s.testSymbol} with {CASH_TOKEN.symbol} or sell it back, at the onchain price the protocol agent publishes. Your {CASH_TOKEN.symbol} is retired and
                new {s.testSymbol} is issued to your wallet (and the other way round when you sell), so there is no order book and no counterparty to wait for.
              </p>
              <p>Trading pauses while the price is out of date. Your first trade in each direction asks your wallet to approve the amount, then to trade.</p>
            </div>
          </div>
        </section>
      )}

      <section className="space-y-6">
        <SectionHead
          n={HAS_DESK ? '02' : '01'}
          title="Price"
          aside={
            <div role="group" aria-label="Range" className="inline-flex rounded-lg border bg-card p-1 font-mono text-xs">
              {RANGES.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={range === r.id}
                  onClick={() => setRange(r.id)}
                  className={`rounded-md px-2.5 py-1 ${range === r.id ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {r.label}
                </button>
              ))}
            </div>
          }
        />
        {!data ? (
          <div className="h-64 animate-pulse rounded bg-muted" />
        ) : pts.length > 1 ? (
          <LineChart
            series={[{ id: 'px', name: data.history.ticker, color: 'var(--viz-1)', points: pts }]}
            label={`${data.history.ticker} ${intraday ? 'price' : 'daily close'} in USD per token, ${fmtPct(change ?? 0, 2)} over the period`}
            formatY={(v) => fmtUsd(v, 2)}
            height={intraday && vol.length ? 320 : 280}
            {...(INTRADAY_AXIS[range] ? { formatX: INTRADAY_AXIS[range], formatXLong: (t: number) => etLong.format(t * 1000) } : {})}
            bars={vol.length ? { points: vol, name: 'Volume', format: (v) => fmtUsdCompact(v) } : undefined}
          />
        ) : (
          <p className="text-sm text-muted-foreground">{data.history.error ?? 'No market history for this ticker.'}</p>
        )}
        <p className="text-xs text-muted-foreground">
          {onDex ? (
            <>
              Price and USD volume of the real {s?.symbol} token, which trades around the clock on Base ({data?.history.venue}, via GeckoTerminal), so nights and
              weekends move too. Times are New York time.
            </>
          ) : intraday ? (
            <>
              {s?.kind === 'crypto' ? '24/7 price' : 'Pre-market, regular and after-hours price'} of {data?.history.ticker ?? '…'}
              {s?.multiplier && s.multiplier !== 1 ? ` × ${Number(s.multiplier.toFixed(4))} token multiplier` : ''}, with USD volume, from Yahoo Finance
              {s?.kind === 'crypto' ? '' : ': this token has no Base pool deep enough to chart around the clock'}. Times are New York time.
            </>
          ) : (
            <>
              Daily close of the real-world {s?.kind === 'crypto' ? 'asset' : 'share'} ({data?.history.ticker ?? '…'})
              {s?.multiplier && s.multiplier !== 1 ? ` × ${Number(s.multiplier.toFixed(4))} token multiplier` : ''}, from Yahoo Finance.
            </>
          )}{' '}
          For context only: the test token trades at the onchain price above, which the protocol agent syncs as it moves, around the clock (from the Base market
          outside US trading hours).
        </p>
      </section>

      <section className="space-y-6">
        <SectionHead n={HAS_DESK ? '03' : '02'} title="Held by" />
        {!data ? (
          <div className="h-24 animate-pulse rounded bg-muted" />
        ) : holders === null ? (
          <p className="text-sm text-muted-foreground">Couldn&apos;t read ITF holdings right now.</p>
        ) : holders.length === 0 ? (
          <p className="text-muted-foreground">
            No ITF holds {s?.symbol} yet.{' '}
            <Link href={`/dashboard/create?stock=${encodeURIComponent(s?.symbol ?? '')}`} className="text-brand underline underline-offset-2">
              Be the first to launch one
            </Link>
            .
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b-2 border-foreground text-left font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground">
                <tr>
                  <th className="py-2 pr-4 font-medium">ITF</th>
                  <th className="py-2 pr-4 font-medium">Manager</th>
                  <th className="py-2 pr-4 text-right font-medium">Target weight</th>
                  <th className="py-2 pr-4 text-right font-medium">Held</th>
                  <th className="py-2 text-right font-medium">Value</th>
                </tr>
              </thead>
              <tbody>
                {holders.map((h) => (
                  <tr key={h.etf.address} className="border-b border-foreground/10 last:border-0">
                    <td className="py-3 pr-4">
                      <Link href={`/dashboard/etfs/${h.etf.address}`} className="font-display text-xl hover:text-brand">
                        {h.etf.name}
                      </Link>
                      <span className="ml-2 font-mono text-[11px] text-muted-foreground">{h.etf.symbol}</span>
                      {!h.active && <span className="ml-2 font-mono text-[11px] text-muted-foreground">(removed)</span>}
                    </td>
                    <td className="py-3 pr-4 text-xs">
                      <ManagerName address={h.etf.manager} you={account} />
                    </td>
                    <td className="py-3 pr-4 text-right font-mono tabular-nums">{bpsToPct(h.targetWeightBps)}</td>
                    <td className="py-3 pr-4 text-right font-mono tabular-nums">{h.balance.toLocaleString('en-US', { maximumFractionDigits: 4 })}</td>
                    <td className="py-3 text-right font-mono tabular-nums">{usd(data.onchain?.price ? h.balance * data.onchain.price : null)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p className="text-xs text-muted-foreground">
        Testnet only. {s?.testSymbol ?? 'This token'} is a simulated test token with no value, not a share of {s?.name ?? 'the company'}, and nothing here is an
        offer or investment advice.
      </p>
    </div>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string | null; sub?: string; tone?: 'up' | 'down' }) {
  return (
    <div className="min-w-0">
      <dt className="eyebrow">{label}</dt>
      <dd className="mt-2 font-display text-4xl tabular-nums">{value ?? <span className="inline-block h-9 w-24 animate-pulse rounded bg-muted align-middle" />}</dd>
      {sub && <dd className={`mt-1 truncate font-mono text-[11px] ${tone === 'up' ? 'text-success' : tone === 'down' ? 'text-destructive' : 'text-muted-foreground'}`}>{sub}</dd>}
    </div>
  );
}
