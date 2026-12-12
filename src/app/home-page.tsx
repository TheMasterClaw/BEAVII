'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { ArrowRight, ArrowUpRight } from 'lucide-react';
import { useWalletAuth } from '@/hooks/use-wallet-auth';
import { Button } from '@/components/ui/button';
import { FundCover, coverTheme } from '@/components/FundCover';
import { BrandMark } from '@/components/BrandMark';
import { BASE_SEPOLIA } from '@/config/base-sepolia';
import { bpsToPct, isTestFund, type EtfDetail, type EtfSummary } from '@/lib/etf-shared';
import { SectionHead } from '@/components/ui/section-head';

// "The Beaver Ledger" landing (.stitch/DESIGN.md). Every number on this page is live from the chain; page.tsx
// reads it on the server so the first paint already has it.

const usd = (n: number, max = 2) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : max });

export type LedgerData = { funds: EtfSummary[] | null; flagship: EtfDetail | null };

/** Funds, largest first, and the largest one's detail. Starts from the server's copy; fetches only what it lacks. */
function useLedger(initial: LedgerData) {
  const [funds, setFunds] = useState<EtfSummary[] | null>(initial.funds);
  const [flagship, setFlagship] = useState<EtfDetail | null>(initial.flagship);
  useEffect(() => {
    if (initial.funds && (initial.flagship || initial.funds.length === 0)) return;
    let live = true;
    (async () => {
      try {
        let list = initial.funds;
        if (!list) {
          const res = await fetch('/api/etfs');
          const body = (await res.json()) as { etfs?: EtfSummary[] };
          list = (body.etfs ?? []).filter((e) => !isTestFund(e)).sort((a, b) => b.totalValueUsd - a.totalValueUsd);
          if (!live) return;
          setFunds(list);
        }
        if (list[0]) {
          const d = await fetch(`/api/etfs/${list[0].address}`).then((r) => r.json());
          if (live) setFlagship(d as EtfDetail);
        }
      } catch {
        if (live) setFunds((f) => f ?? []);
      }
    })();
    return () => {
      live = false;
    };
  }, [initial]);
  return { funds, flagship };
}

function Masthead() {
  // Rendered after mount so the server and client agree on the date.
  const [date, setDate] = useState('');
  useEffect(() => {
    setDate(new Date().toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }));
  }, []);
  return (
    <div className="border-b border-foreground/15">
      <div className="container mx-auto flex items-center justify-between gap-4 py-2 font-mono text-[10.5px] uppercase tracking-[0.1em] text-muted-foreground">
        <span>Vol. I · {BASE_SEPOLIA.name} edition</span>
        <span className="hidden sm:inline">{date || ' '}</span>
        <span>Testnet · tokens have no value</span>
      </div>
    </div>
  );
}

function Ticker({ flagship }: { flagship: EtfDetail | null }) {
  const items = (flagship?.holdings ?? []).filter((h) => h.priceUsd != null);
  if (!items.length) return <div className="h-10 border-b border-foreground/15" aria-hidden="true" />;
  const row = (dup: boolean) =>
    items.map((h) => (
      <span key={`${h.symbol}${dup ? '-2' : ''}`} className="flex shrink-0 items-center gap-2 px-6" aria-hidden={dup || undefined}>
        {h.iconUrl && <Image src={h.iconUrl} alt="" width={14} height={14} className="rounded-full" unoptimized />}
        <span className="text-foreground">{h.symbol}</span>
        <span className="tabular-nums">{usd(h.priceUsd!)}</span>
        <span className="text-foreground/25">/</span>
      </span>
    ));
  return (
    <div className="ticker overflow-hidden border-b border-foreground/15 bg-card/60" aria-label="Stock prices in the flagship ITF">
      <div className="ticker-track flex w-max py-2.5 font-mono text-xs text-muted-foreground">
        {row(false)}
        {row(true)}
      </div>
    </div>
  );
}

function CoverStory({ fund }: { fund: EtfDetail | null }) {
  if (!fund) {
    return (
      <div className="space-y-4" aria-busy="true">
        <div className="aspect-square animate-pulse rounded-sm bg-secondary" />
        <div className="h-5 w-2/3 animate-pulse rounded bg-secondary" />
        <div className="h-4 w-1/2 animate-pulse rounded bg-secondary" />
      </div>
    );
  }
  const holdings = [...fund.holdings].sort((a, b) => b.actualWeightBps - a.actualWeightBps);
  const colors = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)', 'var(--viz-5)', 'var(--viz-6)', 'var(--viz-other)'];
  return (
    <Link href={`/dashboard/etfs/${fund.address}`} className="group block">
      <figure>
        <FundCover address={fund.address} src={fund.coverUrl} theme={coverTheme(fund)} symbol={fund.symbol} label="Cover story" priority sizes="(min-width: 1024px) 40vw, 100vw" className="transition-transform duration-500 group-hover:scale-[1.01]" />
        <figcaption className="mt-4">
          <div className="flex items-baseline justify-between gap-3 border-b border-foreground/15 pb-3">
            <span className="font-display text-3xl leading-tight group-hover:text-brand">{fund.name}</span>
            <span className="font-mono text-xs text-muted-foreground">{fund.symbol}</span>
          </div>
          <dl className="grid grid-cols-3 divide-x divide-foreground/15 border-b border-foreground/15 py-3 font-mono">
            <div className="pr-3">
              <dt className="text-[10px] uppercase tracking-[0.08em] text-muted-foreground">NAV / share</dt>
              <dd className="mt-1 text-lg tabular-nums">{usd(fund.navPerShare, 4)}</dd>
            </div>
            <div className="px-3">
              <dt className="text-[10px] uppercase tracking-[0.08em] text-muted-foreground">AUM</dt>
              <dd className="mt-1 text-lg tabular-nums">{usd(fund.totalValueUsd)}</dd>
            </div>
            <div className="pl-3">
              <dt className="text-[10px] uppercase tracking-[0.08em] text-muted-foreground">Fee</dt>
              <dd className="mt-1 text-lg tabular-nums">{bpsToPct(fund.fees.managementFeeBps)}/yr</dd>
            </div>
          </dl>
          <div className="mt-3 flex h-1.5 overflow-hidden rounded-full" aria-hidden="true">
            {holdings.map((h, i) => (
              <span key={h.token} style={{ width: `${h.actualWeightBps / 100}%`, background: colors[Math.min(i, colors.length - 1)] }} />
            ))}
          </div>
          <p className="mt-2 font-mono text-[11px] text-muted-foreground">
            {holdings.length} stocks · {holdings.slice(0, 4).map((h) => h.symbol).join(' · ')}
            {holdings.length > 4 ? ' …' : ''}
          </p>
        </figcaption>
      </figure>
    </Link>
  );
}

const steps = [
  {
    title: 'Get test funds',
    body: 'Gas comes from the Base Sepolia faucet. Test cash is free: mint 1,000 tUSDC in one click from your portfolio.',
    href: '/dashboard',
    cta: 'Portfolio',
  },
  {
    title: 'Buy an ITF',
    body: 'Pick a basket. Your tUSDC buys every stock in it at NAV, in a single transaction. Sell for cash or take the stocks themselves.',
    href: '/dashboard/etfs',
    cta: 'Explore',
  },
  {
    title: 'Launch one, earn its fees',
    body: 'Choose up to 20 of 415 tokenized stocks, set weights and fees, and earn new shares as the fund grows.',
    href: '/dashboard/create',
    cta: 'Launch',
  },
];

const fees = [
  ['Management', 'up to 5% / yr', 'Streamed as new shares, so the manager owns rate × time of AUM'],
  ['Entry', 'up to 1%', 'Taken from the shares minted on each deposit'],
  ['Exit', 'up to 1%', 'Taken from the shares sold'],
  ['Protocol', '20% of fees', 'The manager keeps the other 80%'],
];

export function HomePage({ initial }: { initial: LedgerData }) {
  const { isAuthenticated } = useWalletAuth();
  const { funds, flagship } = useLedger(initial);
  const shelf = (funds ?? []).slice(0, 6);

  return (
    <div className="paper-grain">
      <Masthead />
      <Ticker flagship={flagship} />

      {/* Front page */}
      <section className="container mx-auto grid gap-12 py-14 sm:py-20 lg:grid-cols-12 lg:gap-16">
        <div className="animate-fade-in flex flex-col lg:col-span-7">
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground">§ Front page</p>
          <h1 className="mt-6 text-[clamp(3.5rem,9vw,8.5rem)] leading-[0.88]">
            Stock baskets,
            <br />
            <em className="text-brand">onchain.</em>
          </h1>
          <div className="mt-10 grid gap-8 border-t border-foreground/15 pt-8 sm:grid-cols-[1fr_auto] sm:items-end">
            <p className="max-w-md text-lg leading-relaxed text-muted-foreground">
              <span className="text-foreground">Buy a basket of tokenized stocks in one transaction,</span> or launch your
              own <abbr title="Investor Traded Fund" className="no-underline">ITF</abbr> on Base and earn its fees.
            </p>
            <div className="flex flex-wrap items-center gap-5">
              <Button size="lg" asChild>
                <Link href="/dashboard/etfs">
                  Explore ITFs <ArrowRight />
                </Link>
              </Button>
              <Link
                href={isAuthenticated ? '/dashboard' : '/dashboard/create'}
                className="text-sm font-medium underline decoration-brand decoration-2 underline-offset-[6px] hover:text-brand"
              >
                {isAuthenticated ? 'Your portfolio' : 'Launch your own'}
              </Link>
            </div>
          </div>
          <dl className="mt-auto grid grid-cols-3 gap-6 pt-12 font-mono">
            {[
              ['415', 'tokenized stocks'],
              ['≤ 20', 'stocks per ITF'],
              [funds ? String(funds.length) : '—', 'ITFs live'],
            ].map(([v, k]) => (
              <div key={k}>
                <dd className="font-display text-5xl tabular-nums">{v}</dd>
                <dt className="mt-1 text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground">{k}</dt>
              </div>
            ))}
          </dl>
        </div>
        <div className="animate-fade-in-delay lg:col-span-5">
          <CoverStory fund={flagship} />
        </div>
      </section>

      {/* §01 How it works */}
      <section className="container mx-auto py-14 sm:py-20">
        <SectionHead n="01" title="How it works" />
        <ol>
          {steps.map((s, i) => (
            <li key={s.title} className="group grid grid-cols-[auto_1fr] items-baseline gap-x-6 gap-y-2 border-b border-foreground/15 py-8 sm:grid-cols-[4rem_14rem_1fr_7rem] sm:gap-x-10 lg:grid-cols-[5rem_18rem_1fr_7rem]">
              <span className="font-display text-6xl leading-none text-brand sm:text-7xl">{i + 1}</span>
              <h3 className="text-xl font-semibold tracking-tight">{s.title}</h3>
              <p className="col-span-2 leading-relaxed text-muted-foreground sm:col-span-1">{s.body}</p>
              <Link
                href={s.href}
                className="col-span-2 inline-flex items-center gap-1 font-mono text-xs uppercase tracking-[0.08em] hover:text-brand sm:col-span-1 sm:justify-self-end"
              >
                {s.cta} <ArrowUpRight className="h-3.5 w-3.5 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
              </Link>
            </li>
          ))}
        </ol>
      </section>

      {/* §02 On the shelf */}
      <section className="container mx-auto py-14 sm:py-20">
        <SectionHead
          n="02"
          title="On the shelf"
          aside={
            <Link href="/dashboard/etfs" className="hidden font-mono text-xs uppercase tracking-[0.08em] hover:text-brand sm:inline">
              All ITFs →
            </Link>
          }
        />
        {funds && funds.length === 0 ? (
          <p className="py-10 text-muted-foreground">
            No ITFs yet. <Link href="/dashboard/create" className="text-brand underline underline-offset-4">Launch the first one.</Link>
          </p>
        ) : (
          <ul className="mt-8 grid gap-x-8 gap-y-12 sm:grid-cols-2 lg:grid-cols-3">
            {(funds ? shelf : Array.from({ length: 3 }, () => null)).map((f, i) =>
              f ? (
                <li key={f.address}>
                  <Link href={`/dashboard/etfs/${f.address}`} className="group block">
                    <FundCover address={f.address} src={f.coverUrl} theme={coverTheme(f)} symbol={f.symbol} label={`No. ${i + 1}`} className="transition-transform duration-500 group-hover:scale-[1.01]" />
                    <div className="mt-4 flex items-baseline justify-between gap-3">
                      <span className="truncate font-display text-2xl group-hover:text-brand">{f.name}</span>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">{f.symbol}</span>
                    </div>
                    {f.description && <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{f.description}</p>}
                    <p className="mt-3 flex gap-4 border-t border-foreground/15 pt-3 font-mono text-xs text-muted-foreground">
                      <span>
                        AUM <span className="text-foreground tabular-nums">{usd(f.totalValueUsd)}</span>
                      </span>
                      <span>
                        Stocks <span className="text-foreground">{f.assetCount}</span>
                      </span>
                      <span>
                        Fee <span className="text-foreground">{bpsToPct(f.fees.managementFeeBps)}</span>
                      </span>
                    </p>
                  </Link>
                </li>
              ) : (
                <li key={i} aria-hidden="true">
                  <div className="aspect-square animate-pulse rounded-sm bg-secondary" />
                  <div className="mt-4 h-6 w-2/3 animate-pulse rounded bg-secondary" />
                </li>
              )
            )}
            {funds && shelf.length > 0 && shelf.length < 3 && (
              <li>
                <Link
                  href="/dashboard/create"
                  className="group flex aspect-square flex-col items-center justify-center gap-3 rounded-sm border border-dashed border-foreground/25 p-8 text-center transition-colors hover:border-brand"
                >
                  <span className="font-display text-3xl group-hover:text-brand">Your ITF here</span>
                  <span className="max-w-[16rem] text-sm text-muted-foreground">
                    Pick up to 20 stocks, set your fees, and earn a share of the fund for running it.
                  </span>
                  <span className="mt-2 inline-flex items-center gap-1 font-mono text-xs uppercase tracking-[0.08em] group-hover:text-brand">
                    Launch one <ArrowUpRight className="h-3.5 w-3.5" />
                  </span>
                </Link>
              </li>
            )}
          </ul>
        )}
      </section>

      {/* §03 The fine print */}
      <section className="container mx-auto py-14 sm:py-20">
        <SectionHead n="03" title="The fine print, set large" />
        <div className="mt-10 grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-4">
            <BrandMark size={260} className="mx-auto lg:mx-0" />
            <p className="mt-4 text-center font-display text-2xl italic text-muted-foreground lg:text-left">
              &ldquo;I read the prospectus so you don&rsquo;t have to. Then I made it short.&rdquo;
            </p>
          </div>
          <div className="lg:col-span-8">
            <table className="w-full text-left">
              <caption className="sr-only">Manager fees and limits</caption>
              <thead className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground">
                <tr className="border-b border-foreground">
                  <th className="py-2 pr-4 font-medium">Fee</th>
                  <th className="py-2 pr-4 font-medium">Limit</th>
                  <th className="hidden py-2 font-medium sm:table-cell">How it is paid</th>
                </tr>
              </thead>
              <tbody>
                {fees.map(([k, v, how]) => (
                  <tr key={k} className="border-b border-foreground/15">
                    <td className="py-4 pr-4 font-semibold">{k}</td>
                    <td className="py-4 pr-4 font-mono tabular-nums text-brand">{v}</td>
                    <td className="hidden py-4 text-sm text-muted-foreground sm:table-cell">{how}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="mt-8 grid gap-6 sm:grid-cols-2">
              <p className="leading-relaxed text-muted-foreground">
                <span className="font-semibold text-foreground">Selling always works.</span> Sell at NAV for tUSDC,
                or take the stocks themselves, even if a manager pauses the fund.
              </p>
              {/* Hidden for now, with the Agents nav entry.
              <p className="leading-relaxed text-muted-foreground">
                <span className="font-semibold text-foreground">Agents get a leash.</span> Give your own AI agent a scoped
                account with spending limits, sell caps and rebalancing rights you control.
              </p>
              */}
            </div>
            <p className="mt-8 border-l-2 border-brand pl-4 text-sm leading-relaxed text-muted-foreground">
              Every token here is on {BASE_SEPOLIA.name} and has no value. Test stocks are simulated mirrors, not shares.
              ITFs are not registered funds. Nothing here is an offer or investment advice.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
