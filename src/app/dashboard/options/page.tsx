'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatEther, parseEther, parseUnits } from 'viem';
import { Layers, RefreshCw, Wallet } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { CASH_TOKEN, explorerUrl } from '@/config/base-sepolia';
import { b20Abi, optionsAbi, optionsBookAbi } from '@/lib/abis/client';
import { formatAge } from '@/lib/utils';
import { txErrorMessage, useInjectedWallet } from '@/hooks/use-injected-wallet';
import { PayoffChart } from '@/components/options/payoff-chart';
import { StrategyPanel } from '@/components/options/strategy-panel';
import { OrderBookPanel, type BookSeriesRef } from '@/components/options/order-book-panel';
import { VolStrip } from '@/components/options/vol-strip';
import { BacktestPanel } from '@/components/options/backtest-panel';
import { HistoryPanel } from '@/components/options/history-panel';
import { useOptionsBook } from '@/hooks/use-options-book';
import { planCombo, type ComboPlan } from '@/lib/options-combo';
import {
  YEAR_SECONDS,
  exerciseFee,
  expectedMove,
  formatExpiry,
  greeks,
  strategyStats,
  type Leg,
  listedExpiries,
  quoteOption,
  strikeLadder,
  toStrike8,
  tradeFee,
  type OptionFees,
  type OptionParams,
} from '@/lib/options-math';

interface Underlying {
  symbol: string;
  testSymbol: string;
  name: string;
  address: string;
  iconUrl: string | null;
  decimals?: number;
  spot: number | null;
  spotAgeSec: number | null;
  vol: number | null;
}

interface Position {
  id: string;
  symbol: string | null;
  testSymbol: string | null;
  underlying: string;
  expiry: number;
  isCall: boolean;
  strike: number;
  settled: boolean;
  settlementPrice: number | null;
  payoutPerShare: number | null;
  openInterest: string;
  size: string;
  costBasisUsd?: number;
}

interface OptionsResponse {
  deployed: boolean;
  address: string | null;
  paused?: boolean;
  hint?: string;
  error?: string;
  params: OptionParams & { maxPriceAge: number; maxUtilizationBps: number };
  fees: OptionFees;
  platform: null | { treasury: string; feesCollectedUsd: number };
  underlyings: Underlying[];
  pool: null | {
    cashUsd: number;
    lockedUsd: number;
    owedUsd: number;
    poolValueUsd: number;
    freeUsd: number;
    totalShares: string;
    sharePrice: number;
    activeSeries: number;
  };
  series: Position[];
  user: null | {
    cash: string;
    allowance: string;
    lpShares: string;
    lpValueUsd: number;
    lpCostBasisUsd: number;
    lpRealizedPnlUsd: number;
    realizedPnlUsd: number;
    totalTrades: number;
    positions: Position[];
  };
}

interface ChainQuote {
  spot: bigint;
  fairPerUnit: bigint;
  askPerUnit: bigint;
  bidPerUnit: bigint;
  collateralPerUnit: bigint;
  timeToExpiry: bigint;
}

const OPTION_ERRORS: Record<string, string> = {
  StalePrice: 'This stock’s onchain price is too old to trade on. The protocol agent pushes prices as they move and refreshes each at least hourly, around the clock; try again after the next sync.',
  InsufficientLiquidity: 'The pool does not have enough free collateral for this size. Try a smaller size, or add liquidity.',
  TradingClosed: 'Trading on this series has closed. It settles at expiry; exercise it then.',
  BadStrike: 'That strike is not listed (it must be on the strike grid and within ±50% of the price).',
  BadExpiry: 'That expiry is not listed.',
  NotOptionable: 'Options are not enabled on this stock.',
  SizeTooSmall: 'The minimum size is 0.001 of a share.',
  TooManySeries: 'The pool has reached its limit of open series. Trade an existing strike, or try after the next expiry.',
  NoSettlementPrice: 'This series has expired but no settlement price has been pushed yet. Try again after the next price sync.',
  NotExpired: 'This option has not expired yet. Sell it back to the pool instead.',
  Slippage: 'The price moved since your quote. Try again.',
  EnforcedPause: 'New trades are paused. You can still sell, exercise and withdraw.',
};

function errorText(e: unknown) {
  const msg = txErrorMessage(e);
  return OPTION_ERRORS[msg] ?? msg;
}

const usd = (n: number | null | undefined, max = 2) =>
  n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: max });
const num = (n: number, max = 4) => n.toLocaleString('en-US', { maximumFractionDigits: max });
const pct = (n: number, d = 1) => `${(n * 100).toFixed(d)}%`;
const signedUsd = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : '−'}${usd(Math.abs(n))}`);
const pnlClass = (n: number | null | undefined) => (n == null || Math.abs(n) < 0.005 ? '' : n > 0 ? 'text-success' : 'text-destructive');
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const CASH_SCALE = 10n ** BigInt(18 - CASH_TOKEN.decimals);
const SIZE_PRESETS = ['0.01', '0.1', '0.5', '1'];

/** Tints its value green or red for a moment when the shown cent changes, then fades back. */
function Tick({ v, children }: { v: number; children: React.ReactNode }) {
  const prev = useRef(v);
  const [dir, setDir] = useState<0 | 1 | -1>(0);
  useEffect(() => {
    if (Math.abs(v - prev.current) < 0.005) return;
    setDir(v > prev.current ? 1 : -1);
    prev.current = v;
    const t = setTimeout(() => setDir(0), 700);
    return () => clearTimeout(t);
  }, [v]);
  const tint = dir > 0 ? 'bg-success/15' : dir < 0 ? 'bg-destructive/15' : 'bg-transparent';
  return <span className={`-mx-1 rounded px-1 transition-colors duration-700 ${tint}`}>{children}</span>;
}

/** Seconds since the chain last loaded, with a dot that pulses once on each load. */
function LiveAge({ at }: { at: number }) {
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  if (!at) return null;
  const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-normal normal-case tracking-normal text-muted-foreground tabular-nums">
      <span className="relative flex h-1.5 w-1.5">
        <span key={at} className="absolute inline-flex h-full w-full rounded-full bg-success opacity-60 animate-ping [animation-iteration-count:1]" />
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-success/70" />
      </span>
      updated {secs}s ago
    </span>
  );
}

export default function OptionsPage() {
  const { account, wrongChain, connect, ensureBaseSepolia, read, write } = useInjectedWallet();
  const [data, setData] = useState<OptionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; msg: string; tx?: string } | null>(null);
  const [symbol, setSymbol] = useState<string>('');
  const [expiry, setExpiry] = useState<number>(0);
  const [pick, setPick] = useState<{ isCall: boolean; strike: number } | null>(null);
  const [size, setSize] = useState('0.1');
  const [quote, setQuote] = useState<ChainQuote | null>(null);
  const [preview, setPreview] = useState<{ premium: bigint; fee: bigint } | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [lpAmount, setLpAmount] = useState('');
  const [lpShares, setLpShares] = useState('');
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [refreshKey, setRefreshKey] = useState(0);
  const [bookPick, setBookPick] = useState<{ isCall: boolean; strike: number } | null>(null);
  const book = useOptionsBook(account, refreshKey);
  const [lastPick, setLastPick] = useState<string>('');
  const [loadedAt, setLoadedAt] = useState(0);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/options${account ? `?address=${account}` : ''}`, { cache: 'no-store' });
      setData(await res.json());
      setLoadedAt(Date.now());
    } catch (e) {
      setStatus({ kind: 'err', msg: `Could not load options: ${(e as Error).message}` });
    } finally {
      setLoading(false);
      setNow(Math.floor(Date.now() / 1000));
    }
  }, [account]);

  useEffect(() => {
    load();
    // Refetch every 15s while the tab is visible; between fetches, advance the clock so prices decay in real time.
    const fetchT = setInterval(() => document.visibilityState === 'visible' && load(), 15_000);
    const clockT = setInterval(() => document.visibilityState === 'visible' && setNow(Math.floor(Date.now() / 1000)), 5_000);
    return () => {
      clearInterval(fetchT);
      clearInterval(clockT);
    };
  }, [load]);

  const params = data?.params;
  const underlyings = useMemo(() => (data?.underlyings ?? []).filter((u) => u.spot && u.vol), [data]);
  const stock = underlyings.find((u) => u.symbol === symbol) ?? underlyings[0];
  const expiries = useMemo(() => (params ? listedExpiries(now, params) : []), [now, params]);
  const activeExpiry = expiries.includes(expiry) ? expiry : expiries[0];

  useEffect(() => {
    if (!symbol && underlyings.length) setSymbol((underlyings.find((u) => u.symbol === 'TSLAc') ?? underlyings[0]).symbol);
  }, [symbol, underlyings]);

  // Indicative chain from the same Black-Scholes the contract runs.
  const chain = useMemo(() => {
    if (!stock?.spot || !stock.vol || !params || !activeExpiry) return [];
    const secs = activeExpiry - now;
    return strikeLadder(stock.spot, 6, params).map((k) => ({
      strike: k,
      call: quoteOption(true, stock.spot!, k, stock.vol!, secs, params),
      put: quoteOption(false, stock.spot!, k, stock.vol!, secs, params),
    }));
  }, [stock, params, activeExpiry, now]);

  // Default the ticket to the at-the-money call when the chain changes.
  useEffect(() => {
    if (!chain.length || !stock?.spot) return setPick(null);
    setPick((p) => {
      if (p && chain.some((r) => r.strike === p.strike)) return p;
      const atm = chain.reduce((a, b) => (Math.abs(b.strike - stock.spot!) < Math.abs(a.strike - stock.spot!) ? b : a));
      return { isCall: p?.isCall ?? true, strike: atm.strike };
    });
  }, [chain, stock]);

  const sizeWei = useMemo(() => {
    try {
      const v = parseEther(size || '0');
      return v > 0n ? v : 0n;
    } catch {
      return 0n;
    }
  }, [size]);

  // Exact quote from the contract for the selected option (deployed only).
  useEffect(() => {
    setQuote(null);
    setQuoteErr(null);
    if (!data?.deployed || !data.address || !stock || !pick || !activeExpiry) return;
    let stale = false;
    read<ChainQuote>({
      address: data.address,
      abi: optionsAbi,
      functionName: 'quote',
      args: [stock.address, toStrike8(pick.strike), BigInt(activeExpiry), pick.isCall],
    })
      .then((q) => !stale && setQuote(q))
      .catch((e) => !stale && setQuoteErr(errorText(e)));
    return () => {
      stale = true;
    };
  }, [data?.deployed, data?.address, stock, pick, activeExpiry, read]);

  // Exact premium + platform fee for the chosen size (the fee has a floor, so it is not linear in size).
  useEffect(() => {
    setPreview(null);
    if (!data?.deployed || !data.address || !stock || !pick || !activeExpiry || sizeWei < 10n ** 15n) return;
    let stale = false;
    const t = setTimeout(() => {
      read<readonly [bigint, bigint]>({
        address: data.address!,
        abi: optionsAbi,
        functionName: 'previewBuy',
        args: [stock.address, toStrike8(pick.strike), BigInt(activeExpiry), pick.isCall, sizeWei],
      })
        .then(([premium, fee]) => !stale && setPreview({ premium, fee }))
        .catch(() => undefined);
    }, 250);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [data?.deployed, data?.address, stock, pick, activeExpiry, sizeWei, read]);

  const indicative = pick && chain.find((r) => r.strike === pick.strike)?.[pick.isCall ? 'call' : 'put'];
  const askPerShare = quote ? Number(formatEther(quote.askPerUnit)) : indicative?.ask ?? null;
  const sizeNum = Number(size) || 0;
  const fees = data?.fees;
  const toUsd = (units: bigint) => Number(units) / 10 ** CASH_TOKEN.decimals;
  const premiumUsd = preview ? toUsd(preview.premium) : askPerShare != null ? askPerShare * sizeNum : null;
  const feeUsd = preview ? toUsd(preview.fee) : premiumUsd != null && stock?.spot && fees ? tradeFee(stock.spot * sizeNum, premiumUsd, fees) : null;
  const totalUsd = premiumUsd != null && feeUsd != null ? premiumUsd + feeUsd : null;
  const maxPayout = pick ? pick.strike * sizeNum : null;
  const costPerShare = totalUsd != null && sizeNum > 0 ? totalUsd / sizeNum : null;
  const breakevenPx = pick && costPerShare != null ? (pick.isCall ? pick.strike + costPerShare : pick.strike - costPerShare) : null;
  const feeShare = totalUsd && feeUsd != null ? feeUsd / totalUsd : 0;

  const run = async (label: string, fn: () => Promise<string | undefined>) => {
    setBusy(label);
    setStatus(null);
    try {
      const tx = await fn();
      setStatus({ kind: 'ok', msg: `${label} confirmed`, tx });
      setRefreshKey((k) => k + 1);
      await load();
    } catch (e) {
      setStatus({ kind: 'err', msg: `${label} failed: ${errorText(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const ensureAllowance = async (amount: bigint) => {
    const cash = { address: CASH_TOKEN.address, abi: b20Abi };
    // Check the balance first so the wallet is never asked to approve a trade that can only fail.
    if ((await read<bigint>({ ...cash, functionName: 'balanceOf', args: [account] })) < amount) {
      throw new Error(`Not enough ${CASH_TOKEN.symbol} in your wallet for this trade.`);
    }
    if ((await read<bigint>({ ...cash, functionName: 'allowance', args: [account, data!.address] })) < amount) {
      await write({ ...cash, functionName: 'approve', args: [data!.address, amount] });
    }
  };

  const optionsCall = async (functionName: string, args: readonly unknown[]) =>
    (await write({ address: data!.address!, abi: optionsAbi, functionName, args })).transactionHash;

  const buy = () =>
    run(`Buy ${pick?.isCall ? 'call' : 'put'}`, async () => {
      if (!pick || !stock || !sizeWei) throw new Error('Choose an option and a size.');
      // Re-quote right before sending; allow 1% for a price sync landing in between.
      const args = [stock.address, toStrike8(pick.strike), BigInt(activeExpiry), pick.isCall] as const;
      const [premium, fee] = await read<readonly [bigint, bigint]>({ address: data!.address!, abi: optionsAbi, functionName: 'previewBuy', args: [...args, sizeWei] });
      const maxCost = ((premium + fee) * 101n) / 100n + 1n;
      // The pool pulls the premium and the platform fee in one transaction, so approve both.
      await ensureAllowance(maxCost);
      return optionsCall('buy', [...args, sizeWei, maxCost]);
    });

  /** Pool roll: sell the position back, then buy the same strike one week later (two transactions). */
  const rollPoolPosition = (p: Position) =>
    run('Roll', async () => {
      const sz = parseEther(p.size);
      const next = p.expiry + 7 * 86_400;
      if (!params || next > now + params.maxExpiry) throw new Error('The next weekly expiry is not listed yet.');
      const [proceeds] = await read<readonly [bigint, bigint]>({ address: data!.address!, abi: optionsAbi, functionName: 'previewSell', args: [BigInt(p.id), sz] });
      await optionsCall('sell', [BigInt(p.id), sz, (proceeds * 99n) / 100n]);
      const args = [p.underlying, toStrike8(p.strike), BigInt(next), p.isCall] as const;
      const [premium, fee] = await read<readonly [bigint, bigint]>({ address: data!.address!, abi: optionsAbi, functionName: 'previewBuy', args: [...args, sz] });
      const maxCost = ((premium + fee) * 101n) / 100n + 1n;
      await ensureAllowance(maxCost);
      return optionsCall('buy', [...args, sz, maxCost]);
    });

  const sellPosition = (p: Position) =>
    run('Sell', async () => {
      const sz = parseEther(p.size);
      const [proceeds] = await read<readonly [bigint, bigint]>({ address: data!.address!, abi: optionsAbi, functionName: 'previewSell', args: [BigInt(p.id), sz] });
      return optionsCall('sell', [BigInt(p.id), sz, (proceeds * 99n) / 100n]);
    });

  const exercisePosition = (p: Position) => run('Exercise', () => optionsCall('exercise', [BigInt(p.id), parseEther(p.size)]));

  const addLiquidity = () =>
    run('Add liquidity', async () => {
      const amount = parseUnits(lpAmount, CASH_TOKEN.decimals);
      const opt = { address: data!.address!, abi: optionsAbi };
      const [value, supply] = await Promise.all([
        read<bigint>({ ...opt, functionName: 'poolValue' }),
        read<bigint>({ ...opt, functionName: 'totalLpShares' }),
      ]);
      const VIRTUAL = 10n ** 18n;
      const shares = (amount * CASH_SCALE * (supply + VIRTUAL)) / (value + VIRTUAL);
      await ensureAllowance(amount);
      const hash = await optionsCall('addLiquidity', [amount, (shares * 99n) / 100n]);
      setLpAmount('');
      return hash;
    });

  const removeLiquidity = () =>
    run('Withdraw liquidity', async () => {
      const shares = parseEther(lpShares);
      const opt = { address: data!.address!, abi: optionsAbi };
      const [value, supply] = await Promise.all([
        read<bigint>({ ...opt, functionName: 'poolValue' }),
        read<bigint>({ ...opt, functionName: 'totalLpShares' }),
      ]);
      const VIRTUAL = 10n ** 18n;
      const amount = (shares * (value + VIRTUAL)) / (supply + VIRTUAL) / CASH_SCALE;
      const hash = await optionsCall('removeLiquidity', [shares, (amount * 99n) / 100n]);
      setLpShares('');
      return hash;
    });

  const pool = data?.pool;
  const utilization = pool && pool.cashUsd - pool.owedUsd > 0 ? pool.lockedUsd / (pool.cashUsd - pool.owedUsd) : 0;
  const canTx = Boolean(account && data?.deployed && !busy && !wrongChain);
  const positions = data?.user?.positions ?? [];

  /** Cash you would get closing each position now (bid or payout, after the platform fee) vs what you paid. */
  const marked = positions.map((p) => {
    const u = data?.underlyings.find((x) => x.address.toLowerCase() === p.underlying.toLowerCase());
    const sz = Number(p.size);
    let value: number | null = null;
    if (p.settled) {
      const gross = (p.payoutPerShare ?? 0) * sz;
      value = gross - (fees ? exerciseFee((p.settlementPrice ?? 0) * sz, gross, fees) : 0);
    } else if (u?.spot && u.vol && params) {
      const bid = quoteOption(p.isCall, u.spot, p.strike, u.vol, p.expiry - now, params).bid * sz;
      value = now >= p.expiry ? null : bid - (fees ? tradeFee(u.spot * sz, bid, fees, 'sell') : 0);
      if (now >= p.expiry) {
        const gross = Math.min(Math.max(p.isCall ? u.spot - p.strike : p.strike - u.spot, 0), p.strike) * sz;
        value = gross - (fees ? exerciseFee(u.spot * sz, gross, fees) : 0);
      }
    }
    const paid = p.costBasisUsd ?? null;
    const pnl = value != null && paid != null ? value - paid : null;
    return { p, value, paid, pnl };
  });
  const openPnl = marked.reduce((a, m) => a + (m.pnl ?? 0), 0);
  const realizedPnl = data?.user?.realizedPnlUsd ?? 0;
  const lpPnl = data?.user ? data.user.lpValueUsd - data.user.lpCostBasisUsd + data.user.lpRealizedPnlUsd : 0;
  // Ticket analytics: Greeks, expected move, probability of profit and the payoff curve of the selected option.
  const tYears = activeExpiry ? Math.max(activeExpiry - now, 0) / YEAR_SECONDS : 0;
  const tg = pick && stock?.spot && stock.vol && params ? greeks(pick.isCall, stock.spot, pick.strike, stock.vol, tYears, params.riskFreeRate) : null;
  const em = stock?.spot && stock.vol ? expectedMove(stock.spot, stock.vol, tYears) : null;
  const ticketStats =
    pick && stock?.spot && stock.vol && params && costPerShare != null && sizeNum > 0
      ? strategyStats(
          [{ isCall: pick.isCall, strike: pick.strike, side: 'long', size: sizeNum, premium: costPerShare, capped: pick.isCall }],
          stock.spot,
          stock.vol,
          tYears,
          params.riskFreeRate,
        )
      : null;

  // The order book follows the chain selection unless a strategy leg points it elsewhere.
  // A new chain click (or stock / expiry change) takes the book back to following the chain.
  const pickKey = `${symbol}:${activeExpiry}:${pick?.strike}:${pick?.isCall}`;
  if (pickKey !== lastPick) {
    setLastPick(pickKey);
    if (bookPick) setBookPick(null);
  }
  const bookSel = bookPick ?? pick;
  const bookSeries: BookSeriesRef | null =
    stock && bookSel && activeExpiry
      ? { underlying: stock.address, testSymbol: stock.testSymbol, decimals: stock.decimals ?? 8, strike: bookSel.strike, expiry: activeExpiry, isCall: bookSel.isCall }
      : null;
  const spots = Object.fromEntries((data?.underlyings ?? []).map((u) => [u.address.toLowerCase(), { spot: u.spot, vol: u.vol }]));
  // ---- order book: atomic multi-leg strategies
  const units = (amountUsd: number) => BigInt(Math.round(amountUsd * 10 ** CASH_TOKEN.decimals));
  const approveTo = async (token: string, spender: string, amount: bigint) => {
    const c = { address: token, abi: b20Abi };
    if ((await read<bigint>({ ...c, functionName: 'allowance', args: [account, spender] })) < amount) await write({ ...c, functionName: 'approve', args: [spender, amount] });
  };
  const shortsHeld = new Set((book?.user?.positions ?? []).filter((p) => Number(p.short) > 0 || Number(p.spreadShort) > 0).map((p) => p.seriesId));
  const planFor = (legs: Leg[]): ComboPlan | null =>
    book?.deployed && stock && activeExpiry ? planCombo(legs, stock.address, activeExpiry, book.orders, book.fees, account, shortsHeld) : null;

  const tradeAsOne = (legs: Leg[], plan: ComboPlan) =>
    run('Strategy order', async () => {
      if (!book?.address || !stock) throw new Error('Order book not deployed.');
      // re-plan on the latest book so a filled or cancelled order is not used
      const fresh = planFor(legs) ?? plan;
      if (fresh.missing.length) throw new Error('A leg lost its matching order. Refresh and try again.');
      await approveTo(CASH_TOKEN.address, book.address, units(fresh.cashNeeded * 1.01 + 0.01));
      if (fresh.stockNeeded > 0) await approveTo(stock.address, book.address, BigInt(Math.ceil(fresh.stockNeeded * 1.01 * 10 ** (stock.decimals ?? 8))) + 1n);
      const comboLegs = fresh.legs.map((pl) => ({
        orderId: BigInt(pl.order.orderId),
        size: parseEther(pl.leg.size.toFixed(18)),
        writeFirst: pl.leg.side === 'short',
        hedgeId: pl.hedgeSeriesId ? BigInt(pl.hedgeSeriesId) : 0n,
      }));
      const minNet = units(fresh.net - Math.abs(fresh.net) * 0.01 - 0.01);
      return (await write({ address: book.address, abi: optionsBookAbi, functionName: 'fillMany', args: [comboLegs, minNet] })).transactionHash;
    });

  /** Post every leg as a resting order at its estimated price (shorts are written and fully collateralised). */
  const postLegs = (legs: Leg[]) =>
    run('Post strategy legs', async () => {
      if (!book?.address || !stock || !activeExpiry) throw new Error('Order book not deployed.');
      let last: string | undefined;
      for (const l of legs) {
        const sz = parseEther(l.size.toFixed(18));
        const px = units(Math.max(Number(l.premium.toFixed(2)), 0.01));
        if (l.side === 'long') await approveTo(CASH_TOKEN.address, book.address, (sz * px) / 10n ** 18n + 1n);
        else if (l.isCall) await approveTo(stock.address, book.address, BigInt(Math.ceil(l.size * 10 ** (stock.decimals ?? 8))) + 1n);
        else await approveTo(CASH_TOKEN.address, book.address, units(l.size * l.strike) + 1n);
        last = (
          await write({
            address: book.address,
            abi: optionsBookAbi,
            functionName: 'postOrder',
            args: [stock.address, toStrike8(l.strike), BigInt(activeExpiry), l.isCall, l.side === 'long', sz, px, l.side === 'short'],
          })
        ).transactionHash;
      }
      return last;
    });

  /** "tTSLAc 380 call Dec 4" for any pool or book series id. */
  const describeSeries = (id: string) => {
    const s = [...(data?.series ?? []), ...(data?.user?.positions ?? [])].find((x) => x.id === id) ?? book?.series.find((x) => x.id === id);
    return s ? `${s.testSymbol} ${num(s.strike, 2)} ${s.isCall ? 'call' : 'put'} ${formatExpiry(s.expiry)}` : `series ${id.slice(0, 6)}…`;
  };
  const openSeries = new Set([
    ...(data?.user?.positions ?? []).map((p) => p.id),
    ...(book?.user?.positions ?? []).filter((p) => Number(p.long) + Number(p.short) + Number(p.spreadShort) > 0).map((p) => p.seriesId),
  ]);

  const pickLeg = (leg: Leg) => {
    if (leg.side === 'long' && leg.capped) {
      setPick({ isCall: leg.isCall, strike: leg.strike });
      setSize(String(leg.size));
      document.getElementById('trade-ticket')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      setBookPick({ isCall: leg.isCall, strike: leg.strike });
      document.getElementById('order-book')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const spotStale = stock?.spotAgeSec != null && params ? stock.spotAgeSec > params.maxPriceAge : false;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-5xl leading-[0.95] sm:text-6xl">Options</h1>
            <Badge variant="outline">Fractional calls &amp; puts</Badge>
          </div>
          <p className="text-muted-foreground mt-1 max-w-2xl">
            Buy calls and puts on tokenized stocks in any size, down to 0.001 of a share. Every option is fully backed by
            a tUSDC pool, priced with Black-Scholes, and settled in cash at expiry.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            <RefreshCw className={`h-4 w-4 mr-1 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </Button>
          {account ? (
            <Badge variant={wrongChain ? 'destructive' : 'secondary'} className="font-mono">
              {wrongChain ? 'Wrong network' : short(account)}
            </Badge>
          ) : (
            <Button size="sm" onClick={() => connect().catch((e) => setStatus({ kind: 'err', msg: (e as Error).message }))}>
              <Wallet className="h-4 w-4 mr-1" /> Connect wallet
            </Button>
          )}
          {wrongChain && (
            <Button size="sm" onClick={() => ensureBaseSepolia().catch((e) => setStatus({ kind: 'err', msg: (e as Error).message }))}>
              Switch to Base Sepolia
            </Button>
          )}
        </div>
      </div>

      {status && (
        <div
          role="status"
          className={`rounded-md border px-4 py-3 text-sm ${status.kind === 'ok' ? 'border-success/30 bg-success/10' : 'border-destructive/30 bg-destructive/10'}`}
        >
          {status.msg}
          {status.tx && (
            <a className="ml-2 underline" href={explorerUrl(status.tx, 'tx')} target="_blank" rel="noreferrer">
              View transaction
            </a>
          )}
        </div>
      )}

      {data && !data.deployed && (
        <Card>
          <CardHeader>
            <CardTitle>Options pool not deployed yet</CardTitle>
            <CardDescription>{data.hint}</CardDescription>
          </CardHeader>
        </Card>
      )}
      {data?.error && <p className="text-sm text-destructive">{data.error}</p>}
      {data?.paused && <p className="text-sm text-destructive">New trades and deposits are paused. Selling, exercising and withdrawing still work.</p>}

      {pool && (
        <div className="grid gap-4 md:grid-cols-4">
          <Stat label="Pool value" value={usd(pool.poolValueUsd)} sub={`${usd(pool.cashUsd)} cash`} />
          <Stat label="Free collateral" value={usd(pool.freeUsd)} sub={`${pct(utilization)} utilised (max ${pct((params?.maxUtilizationBps ?? 0) / 10_000, 0)})`} />
          <Stat label="Platform fees earned" value={usd(data?.platform?.feesCollectedUsd ?? 0)} sub={`${pool.activeSeries} open series · ${usd(pool.lockedUsd)} locked`} />
          <Stat
            label="Your options P&L"
            value={data?.user ? signedUsd(openPnl + realizedPnl) : '—'}
            valueClass={data?.user ? pnlClass(openPnl + realizedPnl) : ''}
            sub={data?.user ? `${signedUsd(openPnl)} open · ${signedUsd(realizedPnl)} realised` : 'Connect a wallet'}
          />
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="gap-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Layers className="h-4 w-4" /> Option chain
              <span className="ml-auto">
                <LiveAge at={loadedAt} />
              </span>
            </CardTitle>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Underlying stock">
              {underlyings.map((u) => (
                <Button key={u.symbol} size="sm" variant={stock?.symbol === u.symbol ? 'default' : 'outline'} onClick={() => setSymbol(u.symbol)}>
                  {u.testSymbol}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Expiry">
              {expiries.map((e) => (
                <Button key={e} size="sm" variant={activeExpiry === e ? 'default' : 'ghost'} onClick={() => setExpiry(e)}>
                  {formatExpiry(e)}
                </Button>
              ))}
            </div>
            {stock && (
              <CardDescription>
                {stock.name} · spot {usd(stock.spot)} {stock.spotAgeSec != null && `(${formatAge(stock.spotAgeSec)} old)`} · implied vol{' '}
                {stock.vol != null ? pct(stock.vol, 0) : '—'} · expires {activeExpiry ? new Date(activeExpiry * 1000).toUTCString().replace(':00 GMT', ' UTC') : '—'}
                {spotStale && <span className="text-destructive"> · price too old to trade</span>}
              </CardDescription>
            )}
            {stock && <VolStrip symbol={stock.symbol} iv={stock.vol} />}
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-sm tabular-nums">
                <thead className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
                  <tr className="border-b">
                    <th className="py-2 pr-3 text-right font-medium" colSpan={3}>Calls</th>
                    <th className="py-2 px-3 text-center font-medium">Strike</th>
                    <th className="py-2 pl-3 text-left font-medium" colSpan={3}>Puts</th>
                  </tr>
                  <tr className="border-b">
                    <th className="py-1 pr-3 text-right font-medium">Δ</th>
                    <th className="py-1 pr-3 text-right font-medium">Bid</th>
                    <th className="py-1 pr-3 text-right font-medium">Ask</th>
                    <th />
                    <th className="py-1 pl-3 text-left font-medium">Ask</th>
                    <th className="py-1 pl-3 text-left font-medium">Bid</th>
                    <th className="py-1 pl-3 text-left font-medium">Δ</th>
                  </tr>
                </thead>
                {/* Keyed so switching stock or expiry remounts the cells instead of flashing them all. */}
                <tbody key={`${stock?.symbol}:${activeExpiry}`}>
                  {chain.map((r, i) => {
                    const spotHere = stock?.spot != null && r.strike <= stock.spot && (chain[i + 1]?.strike ?? Infinity) > stock.spot;
                    const itmCall = stock?.spot != null && r.strike < stock.spot;
                    const sel = (isCall: boolean) => pick?.strike === r.strike && pick.isCall === isCall;
                    const cell = (isCall: boolean) =>
                      `cursor-pointer ${sel(isCall) ? 'bg-primary/15' : isCall === itmCall ? 'bg-muted/40' : ''} hover:bg-primary/10`;
                    return (
                      <Fragment key={r.strike}>
                      <tr className="border-b last:border-0">
                        <td className={`py-1.5 pr-3 text-right text-muted-foreground ${cell(true)}`} onClick={() => setPick({ isCall: true, strike: r.strike })}>{r.call.delta.toFixed(2)}</td>
                        <td className={`py-1.5 pr-3 text-right ${cell(true)}`} onClick={() => setPick({ isCall: true, strike: r.strike })}><Tick v={r.call.bid}>{usd(r.call.bid)}</Tick></td>
                        <td className={`py-1.5 pr-3 text-right font-medium ${cell(true)}`} onClick={() => setPick({ isCall: true, strike: r.strike })}>
                          <button type="button" className="underline-offset-2 hover:underline" aria-label={`Buy ${r.strike} call`}><Tick v={r.call.ask}>{usd(r.call.ask)}</Tick></button>
                        </td>
                        <td className="py-1.5 px-3 text-center font-mono font-medium">{num(r.strike, 2)}</td>
                        <td className={`py-1.5 pl-3 font-medium ${cell(false)}`} onClick={() => setPick({ isCall: false, strike: r.strike })}>
                          <button type="button" className="underline-offset-2 hover:underline" aria-label={`Buy ${r.strike} put`}><Tick v={r.put.ask}>{usd(r.put.ask)}</Tick></button>
                        </td>
                        <td className={`py-1.5 pl-3 ${cell(false)}`} onClick={() => setPick({ isCall: false, strike: r.strike })}><Tick v={r.put.bid}>{usd(r.put.bid)}</Tick></td>
                        <td className={`py-1.5 pl-3 text-muted-foreground ${cell(false)}`} onClick={() => setPick({ isCall: false, strike: r.strike })}>{r.put.delta.toFixed(2)}</td>
                      </tr>
                      {spotHere && (
                        <tr aria-hidden>
                          <td colSpan={7} className="p-0">
                            <div className="relative h-px bg-primary/40">
                              <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-primary/40 bg-background px-2 font-mono text-[10px] leading-4 text-primary tabular-nums">
                                {usd(stock!.spot)}
                              </span>
                            </div>
                          </td>
                        </tr>
                      )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
              {!chain.length && <p className="py-6 text-center text-sm text-muted-foreground">{loading ? 'Loading chain…' : 'No priced stocks to show.'}</p>}
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Prices are per one whole share; you can buy any fraction. Shaded cells are in the money. Calls pay at most the
              strike per share (a 100% rally above it), which is how the pool keeps every option fully backed.
            </p>
          </CardContent>
        </Card>

        <Card id="trade-ticket">
          <CardHeader>
            <CardTitle className="text-base">Buy {pick ? `${stock?.testSymbol} ${num(pick.strike, 2)} ${pick.isCall ? 'call' : 'put'}` : 'an option'}</CardTitle>
            <CardDescription>{activeExpiry ? `Expires ${formatExpiry(activeExpiry)}, 21:00 UTC. Trading closes 24h before.` : 'Pick an option from the chain.'}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex gap-1" role="group" aria-label="Call or put">
              {[true, false].map((isCall) => (
                <Button key={String(isCall)} className="flex-1" size="sm" variant={pick?.isCall === isCall ? 'default' : 'outline'} disabled={!pick} onClick={() => pick && setPick({ ...pick, isCall })}>
                  {isCall ? 'Call' : 'Put'}
                </Button>
              ))}
            </div>
            <div className="space-y-2">
              <Label htmlFor="opt-size">Size (shares)</Label>
              <Input id="opt-size" inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value.replace(/[^0-9.]/g, ''))} />
              <div className="flex gap-1">
                {SIZE_PRESETS.map((s) => (
                  <Button key={s} size="sm" variant="ghost" className="h-7 px-2" onClick={() => setSize(s)}>{s}</Button>
                ))}
              </div>
            </div>
            <dl className="grid grid-cols-2 gap-y-1.5 text-sm tabular-nums">
              <dt className="text-muted-foreground">Price per share</dt>
              <dd className="text-right">{usd(askPerShare, 4)}{!quote && askPerShare != null && <span className="text-muted-foreground"> est.</span>}</dd>
              <dt className="text-muted-foreground">Option premium</dt>
              <dd className="text-right">{usd(premiumUsd)}</dd>
              <dt className="text-muted-foreground">Platform fee</dt>
              <dd className="text-right">{usd(feeUsd)}</dd>
              <dt className="font-medium">Total cost</dt>
              <dd className="text-right font-medium">{usd(totalUsd)}</dd>
              <dt className="text-muted-foreground">Breakeven at expiry</dt>
              <dd className="text-right">{usd(breakevenPx)}</dd>
              <dt className="text-muted-foreground">Most you can lose</dt>
              <dd className="text-right text-destructive">{totalUsd != null ? `−${usd(totalUsd)}` : '—'}</dd>
              <dt className="text-muted-foreground">Most you can make</dt>
              <dd className="text-right text-success">{maxPayout != null && totalUsd != null ? `+${usd(Math.max(maxPayout - totalUsd, 0))}` : '—'}</dd>
              <dt className="text-muted-foreground">Probability of profit</dt>
              <dd className="text-right font-medium">{ticketStats ? pct(ticketStats.pop, 0) : '—'}</dd>
              <dt className="text-muted-foreground">Expected move</dt>
              <dd className="text-right">{em != null ? `±${usd(em)}` : '—'}</dd>
              <dt className="text-muted-foreground">Δ / Γ / Θ / Vega</dt>
              <dd className="text-right text-xs">
                {tg ? `${tg.delta.toFixed(2)} / ${tg.gamma.toFixed(3)} / ${usd(tg.theta * sizeNum, 3)}/d / ${usd(tg.vega * sizeNum, 3)}` : '—'}
              </dd>
            </dl>
            {ticketStats && stock?.spot && em != null && (
              <PayoffChart
                curve={ticketStats.curve}
                spot={stock.spot}
                breakevens={ticketStats.breakevens}
                moveRange={[stock.spot - em, stock.spot + em]}
                height={150}
                label="Profit and loss of this option at expiry across stock prices"
              />
            )}
            {feeShare > 0.2 && (
              <p className="text-xs text-muted-foreground">
                The fee is {pct(feeShare, 0)} of this trade because of the {usd(fees?.minTradeFee)} minimum. Larger sizes pay
                proportionally less.
              </p>
            )}
            {quoteErr && <p className="text-xs text-destructive">{quoteErr}</p>}
            <Button className="w-full" disabled={!canTx || !pick || !sizeWei || Boolean(quoteErr) || spotStale} onClick={buy}>
              {busy?.startsWith('Buy') ? 'Buying…' : !account ? 'Connect a wallet to trade' : !data?.deployed ? 'Pool not deployed' : `Buy for ${usd(totalUsd)}`}
            </Button>
            <p className="text-xs text-muted-foreground">
              Premium goes to the pool (fair value plus {params ? pct(params.spreadBps / 10_000, 0) : '—'}). The platform fee is{' '}
              {fees ? `${(fees.takerFeeBps / 100).toFixed(2)}% of the stock value traded, at most ${pct(fees.feeCapBps / 10_000, 1)} of the premium, minimum ${usd(fees.minTradeFee)}` : '—'}.
              No tUSDC? Get some on the Tokenized Stocks page.
            </p>
          </CardContent>
        </Card>
      </div>

      {stock?.spot && stock.vol && params && activeExpiry && chain.length > 0 && (
        <StrategyPanel
          symbol={stock.testSymbol}
          spot={stock.spot}
          vol={stock.vol}
          expiry={activeExpiry}
          now={now}
          strikes={chain.map((r) => r.strike)}
          params={params}
          onPickLeg={pickLeg}
          planFor={book?.deployed ? planFor : undefined}
          onTradeAsOne={account ? tradeAsOne : undefined}
          onPostLegs={account ? postLegs : undefined}
          busy={Boolean(busy)}
        />
      )}

      {stock && <BacktestPanel symbol={stock.symbol} testSymbol={stock.testSymbol} />}

      {params && (
        <div id="order-book">
          <OrderBookPanel
            account={account}
            selected={bookSeries}
            spots={spots}
            params={params}
            now={now}
            read={read}
            write={write}
            run={run}
            busy={busy}
            book={book}
            maxExpiry={now + params.maxExpiry}
          />
        </div>
      )}

      {account && data?.deployed && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Your options</CardTitle>
            <CardDescription>
              Sell back to the pool until 24h before expiry, or hold and exercise after expiry for the cash payout. Value is what
              you would receive now, after fees. {data.user ? `${data.user.totalTrades} trades so far.` : ''}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {positions.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
                    <tr className="border-b">
                      <th className="py-2 pr-4 font-medium">Option</th>
                      <th className="py-2 pr-4 font-medium text-right">Size</th>
                      <th className="py-2 pr-4 font-medium text-right">Paid</th>
                      <th className="py-2 pr-4 font-medium text-right">Value now</th>
                      <th className="py-2 pr-4 font-medium text-right">P&amp;L</th>
                      <th className="py-2 pr-4 font-medium">Status</th>
                      <th className="py-2 font-medium text-right" />
                    </tr>
                  </thead>
                  <tbody>
                    {marked.map(({ p, value, paid, pnl }) => {
                      const sz = Number(p.size);
                      const expired = now >= p.expiry;
                      const open = now + (params?.tradingCutoff ?? 86400) < p.expiry;
                      return (
                        <tr key={p.id} className="border-b last:border-0">
                          <td className="py-2 pr-4 font-medium">
                            {p.testSymbol} {num(p.strike, 2)} {p.isCall ? 'call' : 'put'} · {formatExpiry(p.expiry)}
                          </td>
                          <td className="py-2 pr-4 text-right">{num(sz)}</td>
                          <td className="py-2 pr-4 text-right">{usd(paid)}</td>
                          <td className="py-2 pr-4 text-right">{usd(value)}</td>
                          <td className={`py-2 pr-4 text-right font-medium ${pnlClass(pnl)}`}>
                            {signedUsd(pnl)}
                            {pnl != null && paid ? <span className="ml-1 text-xs font-normal">({pnl >= 0 ? '+' : ''}{pct(pnl / paid, 0)})</span> : null}
                          </td>
                          <td className="py-2 pr-4 text-muted-foreground">
                            {p.settled ? `Settled at ${usd(p.settlementPrice)}` : expired ? 'Expired, awaiting settlement price' : open ? 'Open' : 'Trading closed, settles at expiry'}
                          </td>
                          <td className="py-2 text-right">
                            {open && <Button size="sm" variant="outline" disabled={!canTx} onClick={() => sellPosition(p)}>Sell</Button>}
                            {open && (
                              <Button size="sm" variant="ghost" disabled={!canTx} onClick={() => rollPoolPosition(p)} title="Sell back and buy the same strike one week later (two transactions)">
                                Roll
                              </Button>
                            )}
                            {expired && <Button size="sm" disabled={!canTx} onClick={() => exercisePosition(p)}>{p.settled && !p.payoutPerShare ? 'Clear' : 'Exercise'}</Button>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No options yet. Pick a strike from the chain to buy one.</p>
            )}
          </CardContent>
        </Card>
      )}

      {account && (data?.deployed || book?.deployed) && (
        <HistoryPanel account={account} refreshKey={refreshKey} describe={describeSeries} openSeries={openSeries} />
      )}

      {data?.deployed && pool && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Provide liquidity</CardTitle>
            <CardDescription>
              Liquidity providers are the option writers: they earn every premium and pay every payout. Pool value counts open
              options at fair value. Only cash not backing open options can be withdrawn.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-6 md:grid-cols-3">
            <div>
              <p className="eyebrow">Your position</p>
              <p className="mt-2 font-mono text-2xl font-medium tabular-nums">{usd(data.user?.lpValueUsd ?? 0)}</p>
              <p className="text-xs text-muted-foreground tabular-nums">{num(Number(data.user?.lpShares ?? 0))} shares · {usd(pool.sharePrice, 4)} per share</p>
              {data.user && (data.user.lpCostBasisUsd > 0 || data.user.lpRealizedPnlUsd !== 0) && (
                <p className={`text-xs tabular-nums ${pnlClass(lpPnl)}`}>{signedUsd(lpPnl)} earned as a writer</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="lp-add">Deposit tUSDC</Label>
              <div className="flex gap-2">
                <Input id="lp-add" inputMode="decimal" placeholder="1000" value={lpAmount} onChange={(e) => setLpAmount(e.target.value.replace(/[^0-9.]/g, ''))} />
                <Button disabled={!canTx || !(Number(lpAmount) > 0) || data.paused} onClick={addLiquidity}>{busy === 'Add liquidity' ? 'Adding…' : 'Deposit'}</Button>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="lp-remove">Withdraw shares</Label>
              <div className="flex gap-2">
                <Input id="lp-remove" inputMode="decimal" placeholder="0" value={lpShares} onChange={(e) => setLpShares(e.target.value.replace(/[^0-9.]/g, ''))} />
                <Button variant="ghost" size="sm" className="self-center" onClick={() => setLpShares(data.user?.lpShares ?? '')}>Max</Button>
                <Button variant="outline" disabled={!canTx || !(Number(lpShares) > 0)} onClick={removeLiquidity}>{busy === 'Withdraw liquidity' ? 'Withdrawing…' : 'Withdraw'}</Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">
        Testnet only. European, cash-settled options on test tokens with no value. Settlement uses the first exchange
        price pushed at or after expiry (Friday 21:00 UTC). Onchain prices update when they move (checked every minute, around the clock), so quotes can lag
        the live market.
        {data?.address && (
          <>
            {' '}Pool contract{' '}
            <a className="underline font-mono" href={explorerUrl(data.address)} target="_blank" rel="noreferrer">{short(data.address)}</a>.
          </>
        )}
      </p>
    </div>
  );
}

function Stat({ label, value, sub, valueClass = '' }: { label: string; value: string; sub?: string; valueClass?: string }) {
  return (
    <Card>
      <CardContent>
        <p className="eyebrow">{label}</p>
        <p className={`mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums ${valueClass}`}>{value}</p>
        {sub && <p className="text-xs text-muted-foreground tabular-nums">{sub}</p>}
      </CardContent>
    </Card>
  );
}
