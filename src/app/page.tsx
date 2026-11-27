'use client';

import Link from 'next/link';
import { ArrowRight, ArrowUpRight, Bot, Droplets, Layers, Landmark, PieChart, Zap } from 'lucide-react';
import { useWalletAuth } from '@/hooks/use-wallet-auth';
import { WalletConnectButton } from '@/components/WalletConnectButton';
import { Button } from '@/components/ui/button';
import { BASE_SEPOLIA } from '@/config/base-sepolia';

// Layout from the Stitch "BAEVII UI Redesign" landing screen (.stitch/DESIGN.md).

const stats = [
  { value: '415', label: 'Tokenized stocks' },
  { value: '≤ 20', label: 'Stocks per ITF' },
  { value: '1 tx', label: 'To buy a basket' },
  { value: 'In-kind', label: 'Redemption, always on' },
];

const features = [
  {
    icon: Bot,
    title: 'Agent-ready',
    body: 'Give your own AI agents a scoped account: spending limits, sell caps and rebalancing rights you control.',
    tag: 'Scoped permissions',
  },
  {
    icon: Zap,
    title: 'Built on Base',
    body: 'Every ITF, token and agent action settles on Base, with low fees and fast confirmations.',
    tag: BASE_SEPOLIA.name,
  },
  {
    icon: Landmark,
    title: 'Buy and redeem at NAV',
    body: 'Pay test USDC to buy, redeem for cash or take the stocks themselves. In-kind redemption always works.',
    tag: 'Redeem in kind, even if paused',
  },
];

const steps = [
  {
    icon: Droplets,
    title: 'Get test funds',
    body: 'Gas comes from the Base Sepolia faucet. Test cash is free: mint 1,000 tUSDC in one click.',
    link: { href: '/dashboard', label: 'Open portfolio' },
  },
  {
    icon: PieChart,
    title: 'Buy an ITF',
    body: 'Pick a stock basket. Your tUSDC buys every stock in it at NAV, in a single transaction.',
    link: { href: '/dashboard/etfs', label: 'Explore ITFs' },
  },
  {
    icon: Layers,
    title: 'Launch and earn fees',
    body: 'Choose up to 20 stocks, set weights and fees, and earn new shares as the fund grows.',
    link: { href: '/dashboard/create', label: 'Launch an ITF' },
  },
];

// Illustrative only: shows what an ITF card looks like. Not live data.
const sample = {
  name: 'Mag 7 Basket',
  symbol: 'MAG7',
  nav: '$104.21',
  change: '+1.8%',
  holdings: [
    { t: 'tAAPLc', w: 24, c: 'var(--viz-1)' },
    { t: 'tMSFTc', w: 22, c: 'var(--viz-3)' },
    { t: 'tNVDAc', w: 20, c: 'var(--viz-4)' },
    { t: 'tGOOGLc', w: 16, c: 'var(--viz-2)' },
    { t: 'Others', w: 18, c: 'var(--viz-other)' },
  ],
};
const spark = [12, 18, 15, 22, 21, 30, 28, 36, 34, 42, 47, 52];

function Sparkline() {
  const w = 320;
  const h = 90;
  const max = Math.max(...spark);
  const min = Math.min(...spark);
  const pts = spark.map((v, i) => [(i / (spark.length - 1)) * w, h - ((v - min) / (max - min)) * (h - 10) - 5] as const);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-24 w-full" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="spark-fill" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--success)" stopOpacity="0.25" />
          <stop offset="100%" stopColor="var(--success)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${w},${h} L0,${h} Z`} fill="url(#spark-fill)" />
      <path d={line} fill="none" stroke="var(--success)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function SampleCard() {
  return (
    <div className="relative rounded-2xl border bg-card p-5 shadow-[0_24px_64px_-24px_rgba(16,24,40,0.25)] dark:shadow-[0_24px_64px_-24px_rgba(0,0,0,0.7)] sm:p-6">
      <div className="flex items-start justify-between gap-3 border-b pb-4">
        <div>
          <div className="font-display text-lg font-semibold tracking-tight">{sample.name}</div>
          <div className="eyebrow mt-0.5">Example ITF · illustrative</div>
        </div>
        <span className="rounded-md border border-primary/30 bg-primary/10 px-2 py-1 font-mono text-xs font-medium text-primary">
          {sample.symbol}
        </span>
      </div>

      <div className="mt-4 flex items-end justify-between">
        <div>
          <div className="eyebrow">NAV per share</div>
          <div className="mt-1 font-mono text-3xl font-medium tabular-nums tracking-tight">{sample.nav}</div>
        </div>
        <span className="rounded-md border border-success/30 bg-success/10 px-2 py-1 font-mono text-xs text-success">
          {sample.change}
        </span>
      </div>

      <Sparkline />

      <div className="mt-2 flex items-center justify-between">
        <span className="eyebrow">Allocation</span>
        <span className="font-mono text-[11px] text-muted-foreground">7 stocks</span>
      </div>
      <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-secondary">
        {sample.holdings.map((h) => (
          <span key={h.t} style={{ width: `${h.w}%`, background: h.c }} />
        ))}
      </div>
      <ul className="mt-3 grid grid-cols-2 gap-2">
        {sample.holdings.slice(0, 4).map((h) => (
          <li key={h.t} className="flex items-center justify-between rounded-md border px-2.5 py-1.5 font-mono text-xs">
            <span className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: h.c }} />
              {h.t}
            </span>
            <span className="text-muted-foreground tabular-nums">{h.w}%</span>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex items-center justify-between rounded-lg border bg-secondary/50 px-3 py-2.5 font-mono text-xs">
        <span className="text-muted-foreground">
          Pay 104.21 tUSDC <ArrowRight className="mx-1 inline h-3 w-3" />
          <span className="font-medium text-primary">1.00 {sample.symbol}</span>
        </span>
        <Zap className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
      </div>
    </div>
  );
}

export default function HomePage() {
  const { isAuthenticated } = useWalletAuth();

  return (
    <div className="bg-background">
      {/* Hero */}
      <section className="relative overflow-hidden border-b">
        <div className="hero-glow pointer-events-none absolute inset-0" aria-hidden="true" />
        <div className="grid-texture pointer-events-none absolute inset-0 opacity-60" aria-hidden="true" />
        <div className="container relative mx-auto grid items-center gap-12 py-16 sm:py-20 lg:grid-cols-[1.1fr_1fr] lg:gap-16 lg:py-28">
          <div className="animate-fade-in">
            <span className="inline-flex items-center gap-2 rounded-full border bg-card/70 px-3 py-1 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground backdrop-blur">
              <span className="h-1.5 w-1.5 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]" />
              Testnet · {BASE_SEPOLIA.name}
            </span>
            <h1 className="mt-6 text-balance text-5xl font-semibold leading-[1.02] tracking-[-0.03em] sm:text-6xl lg:text-7xl">
              Stock baskets,
              <br />
              <span className="text-primary">onchain.</span>
            </h1>
            <p className="mt-6 max-w-xl text-pretty text-lg leading-relaxed text-muted-foreground">
              Buy a basket of tokenized stocks in one transaction, or launch your own ITF on Base and earn its fees.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Button size="lg" asChild>
                <Link href="/dashboard/etfs">
                  Explore ITFs <ArrowRight />
                </Link>
              </Button>
              {isAuthenticated ? (
                <Button size="lg" variant="outline" asChild>
                  <Link href="/dashboard">Your portfolio</Link>
                </Button>
              ) : (
                <Button size="lg" variant="outline" asChild>
                  <Link href="/dashboard/create">Launch an ITF</Link>
                </Button>
              )}
            </div>
            <p className="mt-6 font-mono text-xs text-muted-foreground">
              Testnet demo. Test tokens have no value. Not investment advice.
            </p>
          </div>

          <div className="animate-fade-in-delay lg:pl-4">
            <SampleCard />
          </div>
        </div>
      </section>

      {/* Stats strip */}
      <section className="border-b bg-card/40">
        <dl className="container mx-auto grid grid-cols-2 gap-6 py-8 md:grid-cols-4">
          {stats.map((s) => (
            <div key={s.label} className="border-l-2 border-primary/60 pl-4">
              <dd className="font-mono text-2xl font-medium tracking-tight sm:text-3xl">{s.value}</dd>
              <dt className="eyebrow mt-1">{s.label}</dt>
            </div>
          ))}
        </dl>
      </section>

      {/* Features */}
      <section className="container mx-auto py-20 sm:py-24">
        <p className="eyebrow text-primary">Why BAEVII</p>
        <h2 className="mt-3 max-w-2xl text-3xl font-semibold sm:text-4xl">
          Index funds you can hold, launch, and hand to an agent.
        </h2>
        <div className="mt-10 grid gap-4 md:grid-cols-3">
          {features.map(({ icon: Icon, title, body, tag }) => (
            <article key={title} className="group flex flex-col rounded-xl border bg-card p-6 transition-colors hover:border-primary/40">
              <span className="flex h-10 w-10 items-center justify-center rounded-lg border bg-secondary text-primary">
                <Icon className="h-5 w-5" aria-hidden="true" />
              </span>
              <h3 className="mt-5 text-xl font-semibold">{title}</h3>
              <p className="mt-2 flex-1 leading-relaxed text-muted-foreground">{body}</p>
              <div className="mt-6 border-t pt-4">
                <span className="rounded border bg-secondary px-2 py-1 font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
                  {tag}
                </span>
              </div>
            </article>
          ))}
        </div>
      </section>

      {/* How it works */}
      <section className="border-t bg-card/30">
        <div className="container mx-auto py-20 sm:py-24">
          <p className="eyebrow text-primary">How it works</p>
          <h2 className="mt-3 text-3xl font-semibold sm:text-4xl">Three steps, all on testnet.</h2>
          <p className="mt-3 max-w-xl text-muted-foreground">No real money involved. Everything settles on {BASE_SEPOLIA.name}.</p>
          <ol className="mt-10 grid gap-4 md:grid-cols-3">
            {steps.map(({ icon: Icon, title, body, link }, i) => (
              <li key={title} className="flex flex-col rounded-xl border bg-card p-6">
                <div className="flex items-center justify-between border-b pb-4">
                  <span className="rounded border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-xs font-medium text-primary">
                    [{String(i + 1).padStart(2, '0')}]
                  </span>
                  <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                </div>
                <h3 className="mt-5 text-xl font-semibold">{title}</h3>
                <p className="mt-2 flex-1 leading-relaxed text-muted-foreground">{body}</p>
                <Link
                  href={link.href}
                  className="mt-6 inline-flex items-center gap-1 font-mono text-xs text-muted-foreground transition-colors hover:text-primary"
                >
                  {link.label} <ArrowUpRight className="h-3 w-3" />
                </Link>
              </li>
            ))}
          </ol>
          {!isAuthenticated && (
            <div className="mt-10 flex flex-wrap items-center gap-4 rounded-xl border bg-card p-6">
              <div className="flex-1">
                <div className="font-display text-lg font-semibold">Ready to try it?</div>
                <p className="text-sm text-muted-foreground">Log in with any wallet, email or a social account.</p>
              </div>
              <WalletConnectButton variant="default" />
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
