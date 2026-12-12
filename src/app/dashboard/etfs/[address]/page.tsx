'use client';

import { use, useEffect, useMemo, useState } from 'react';
import { useApi, useInvalidateApi } from '@/hooks/use-api';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { formatEther, parseEther, parseEventLogs, parseUnits, zeroAddress } from 'viem';
import { ArrowDownToLine, ArrowUpFromLine, CheckCircle2, Coins, ExternalLink, ImagePlus, RefreshCw, Scale, Wallet } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { ASSETS, CASH_TOKEN, explorerUrl } from '@/config/base-sepolia';
import { b20Abi, vaultAbi } from '@/lib/abis/client';
import { FEE_LIMITS, bpsToPct, hasInvestors, isLegacyFactory, minCashOut, minSharesOut, type EtfDetail } from '@/lib/etf-shared';
import { formatAge } from '@/lib/utils';
import { StalePriceNote } from '@/components/stale-price-note';
import { txErrorMessage, useInjectedWallet } from '@/hooks/use-injected-wallet';
import { NavHistoryCard } from '@/components/charts/nav-history';
import { HoldingsAllocation } from '@/components/charts/holdings-allocation';
import { useListedStocks } from '@/hooks/use-listed-stocks';
import { looksLikeAddress, useImportedAssets } from '@/hooks/use-imported-assets';
import { ActivityFeed } from '@/components/activity/activity-feed';
import { ManagerName } from '@/components/social/manager-name';
import { FeeEarnings, PRESETS, RebalancePreview, presetWeights } from '@/components/etf/manager-tools';
import { FundCover, coverTheme } from '@/components/FundCover';
import { DividendsCard, ManagerDividends } from '@/components/etf/dividends';
import { COVER_ACCEPT, prepareCover, uploadCover } from '@/lib/fund-covers/client';

const usd = (n: number | null | undefined, max = 2) =>
  n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: max });
const qty = (n: number | string, max = 4) => Number(n).toLocaleString('en-US', { maximumFractionDigits: max });
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

type Status = { kind: 'ok' | 'err'; msg: string; tx?: string } | null;
/** A confirmed buy or sell; a buy's shares come from the vault's Deposited event in the receipt. */
type Trade = { side: 'buy' | 'sell'; paid: number; shares: number; inKind?: boolean; tx: string };

export default function EtfDetailPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = use(params);
  const search = useSearchParams();
  const justCreated = search.get('created') === '1';
  const coverFailed = search.get('cover') === 'failed';
  const { account, wrongChain, connect, read, write, signMessage } = useInjectedWallet();
  // With ?account the route reads live (the user's own position); without it, from a ~60s server cache.
  const detail = useApi<EtfDetail>(`/api/etfs/${address}${account ? `?account=${account}` : ''}`, { refetchInterval: 60_000 });
  const etf = detail.data ?? null;
  const loadError = detail.error?.message ?? null;
  const load = detail.refresh;
  const invalidate = useInvalidateApi();
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(
    justCreated
      ? {
          kind: 'ok',
          msg: `Your ITF is live. Share this page so people can invest, then buy in yourself to seed it.${
            coverFailed ? ' Your cover image was not saved; use Change cover to try again.' : ''
          }`,
        }
      : null,
  );
  // Set right after an upload so the new cover shows before the fund list's cover index catches up.
  const [newCover, setNewCover] = useState<string | null>(null);

  const changeCover = async (file: File | undefined) => {
    if (!file || !account) return;
    setBusy('Cover');
    setStatus(null);
    try {
      const { blob } = await prepareCover(file);
      setNewCover(await uploadCover({ vault: address, manager: account, blob, signMessage }));
      setStatus({ kind: 'ok', msg: 'Cover updated' });
    } catch (e) {
      setStatus({ kind: 'err', msg: `Cover update failed: ${txErrorMessage(e)}` });
    } finally {
      setBusy(null);
    }
  };
  const [depositAmt, setDepositAmt] = useState('100');
  const [redeemAmt, setRedeemAmt] = useState('');
  const [inKind, setInKind] = useState(false);
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [trade, setTrade] = useState<Trade | null>(null);

  const run = async (label: string, fn: () => Promise<string | undefined>) => {
    setBusy(label);
    setStatus(null);
    try {
      const tx = await fn();
      // Buys and sells show their own confirmation in the trade widget, next to where the user clicked.
      setStatus(label === 'Buy' || label === 'Sell' ? null : { kind: 'ok', msg: `${label} confirmed`, tx });
      await load();
      // Holdings changed: the ITFs list and portfolio read /api/portfolio, so drop their cached copy.
      invalidate('/api/portfolio');
    } catch (e) {
      setStatus({ kind: 'err', msg: `${label} failed: ${txErrorMessage(e)}` });
    } finally {
      setBusy(null);
    }
  };

  /** Write to this ITF's vault and wait for it to be mined; resolves to the tx hash. */
  const send: SendVault = async (functionName, args = []) =>
    (await write({ address, abi: vaultAbi, functionName, args })).transactionHash;

  /** The vault's current onchain NAV and entry/exit fees, for slippage minimums. */
  const quoteInputs = async () => {
    const v = { address, abi: vaultAbi };
    const [nav, fees] = await Promise.all([
      read<bigint>({ ...v, functionName: 'getNetAssetValue' }),
      read<readonly [number, number, number]>({ ...v, functionName: 'fees' }),
    ]);
    return { nav, entryBps: BigInt(fees[1]), exitBps: BigInt(fees[2]) };
  };

  const faucet = () =>
    run('Faucet', async () => {
      const res = await fetch('/api/stocks/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: account }) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      return body.txHashes?.[0];
    });

  const deposit = () => {
    setTrade(null);
    return run('Buy', async () => {
      const amount = parseUnits(depositAmt, CASH_TOKEN.decimals);
      const cash = { address: CASH_TOKEN.address, abi: b20Abi };
      // Check the balance first so the wallet is never asked to approve a buy that can only fail.
      if ((await read<bigint>({ ...cash, functionName: 'balanceOf', args: [account] })) < amount) {
        throw new Error(`Not enough ${CASH_TOKEN.symbol} in your wallet. Get some from Test funds first.`);
      }
      if ((await read<bigint>({ ...cash, functionName: 'allowance', args: [account, address] })) < amount) {
        await write({ ...cash, functionName: 'approve', args: [address, amount] });
      }
      // Quote at the onchain NAV right before sending: if a price sync moves it more than 1%, the buy reverts.
      const [{ nav, entryBps }, factory] = await Promise.all([quoteInputs(), read<string>({ address, abi: vaultAbi, functionName: 'factory' })]);
      const min = minSharesOut(nav, entryBps, amount, CASH_TOKEN.decimals);
      const v = { address, abi: vaultAbi };
      let receipt;
      if (!isLegacyFactory(factory)) {
        receipt = await write({ ...v, functionName: 'depositWithMin', args: [CASH_TOKEN.address, amount, min] });
      } else {
        // Older vaults have no depositWithMin: dry-run deposit() and hold it to the same minimum before sending.
        const out = await read<bigint>({ ...v, functionName: 'deposit', args: [CASH_TOKEN.address, amount], account });
        if (out < min) throw new Error('The price moved more than 1% since your quote. Try again.');
        receipt = await write({ ...v, functionName: 'deposit', args: [CASH_TOKEN.address, amount] });
      }
      const [ev] = parseEventLogs({ abi: vaultAbi, eventName: 'Deposited', logs: receipt.logs });
      const args = ev?.args as { shares?: bigint } | undefined;
      setTrade({
        side: 'buy',
        paid: Number(depositAmt),
        shares: args?.shares != null ? Number(formatEther(args.shares)) : Number.NaN,
        tx: receipt.transactionHash,
      });
      return receipt.transactionHash;
    });
  };

  const redeem = () => {
    setTrade(null);
    return run('Sell', async () => {
      const kind = inKind || Boolean(etf?.paused);
      const shares = parseEther(redeemAmt);
      // In kind is a pro-rata transfer with no pricing, so only cash redemptions need a minimum.
      const minOut = kind ? BigInt(0) : await quoteInputs().then(({ nav, exitBps }) => minCashOut(nav, exitBps, shares, CASH_TOKEN.decimals));
      const hash = await send('withdraw', [shares, kind ? zeroAddress : CASH_TOKEN.address, minOut]);
      setTrade({ side: 'sell', paid: 0, shares: Number(redeemAmt), inKind: kind, tx: hash });
      setRedeemAmt('');
      return hash;
    });
  };

  if (loadError && !etf) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>ITF not found</CardTitle>
          <CardDescription>{loadError}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" asChild>
            <Link href="/dashboard/etfs">Back to ITFs</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }
  if (!etf) return <p className="text-sm text-muted-foreground">Loading ITF…</p>;

  const me = etf.account;
  const canTx = Boolean(account && !busy);
  const stalest = Math.max(0, ...etf.holdings.map((h) => h.priceAgeSec ?? 0));

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div className="flex min-w-0 items-end gap-5">
          <div className="shrink-0">
            <FundCover address={etf.address} src={newCover ?? etf.coverUrl} theme={coverTheme(etf)} symbol={etf.symbol} sizes="128px" priority className="h-24 w-24 sm:h-32 sm:w-32" />
            {me?.isManager && (
              <label className={`mt-2 flex cursor-pointer items-center justify-center gap-1 text-xs text-muted-foreground hover:text-foreground ${busy ? 'pointer-events-none opacity-50' : ''}`}>
                <ImagePlus className="h-3.5 w-3.5" />
                {busy === 'Cover' ? 'Saving…' : 'Change cover'}
                <input
                  type="file"
                  accept={COVER_ACCEPT}
                  className="sr-only"
                  disabled={Boolean(busy)}
                  onChange={(e) => {
                    changeCover(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </label>
            )}
          </div>
          <div className="min-w-0">
            <Link href="/dashboard/etfs" className="text-sm text-muted-foreground hover:underline">
              ← All ITFs
            </Link>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <h1 className="break-words text-5xl leading-[0.95] sm:text-6xl">{etf.name}</h1>
              <Badge variant="outline" className="font-mono">{etf.symbol}</Badge>
              {me?.isManager && <Badge>You manage this</Badge>}
              {etf.paused && <Badge variant="destructive">Paused</Badge>}
            </div>
            {etf.description && <p className="mt-1 max-w-2xl text-muted-foreground">{etf.description}</p>}
            <p className="mt-1 text-xs text-muted-foreground">
              Managed by <ManagerName address={etf.manager} you={account} />
              {' · '}
              <a className="inline-flex items-center gap-1 underline" href={explorerUrl(etf.address)} target="_blank" rel="noreferrer">
                contract <ExternalLink className="h-3 w-3" />
              </a>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={load}>
            <RefreshCw className="mr-1 h-4 w-4" /> Refresh
          </Button>
          {!account ? (
            <Button size="sm" onClick={() => connect().catch((e) => setStatus({ kind: 'err', msg: txErrorMessage(e) }))}>
              <Wallet className="mr-1 h-4 w-4" /> Connect wallet
            </Button>
          ) : (
            <Badge variant={wrongChain ? 'destructive' : 'secondary'} className="font-mono">
              {wrongChain ? 'Wrong network' : short(account)}
            </Badge>
          )}
        </div>
      </div>

      {status && (
        <div role="status" className={`rounded-md border px-4 py-3 text-sm ${status.kind === 'ok' ? 'border-success/30 bg-success/10' : 'border-destructive/30 bg-destructive/10'}`}>
          {status.msg}
          {status.tx && (
            <a className="ml-2 underline" href={explorerUrl(status.tx, 'tx')} target="_blank" rel="noreferrer">
              View transaction
            </a>
          )}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Assets under management" value={usd(etf.totalValueUsd)} />
        <Stat label={`NAV per ${etf.symbol}`} value={hasInvestors(etf.totalShares) ? usd(etf.navPerShare, 4) : '— no investors yet'} />
        <Stat
          label="Fees"
          value={`${bpsToPct(etf.fees.managementFeeBps)}/yr`}
          sub={`entry ${bpsToPct(etf.fees.entryFeeBps)} · exit ${bpsToPct(etf.fees.exitFeeBps)}`}
        />
        <Stat label="Your position" value={me ? usd(me.valueUsd) : '—'} sub={me ? `${qty(me.shares)} shares · ${qty(me.cash, 2)} tUSDC` : 'Connect a wallet'} />
      </div>

      {etf.pendingFees && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
          Fee change scheduled for {new Date(etf.pendingFeesEta * 1000).toLocaleString()}: management {bpsToPct(etf.pendingFees.managementFeeBps)}/yr, entry{' '}
          {bpsToPct(etf.pendingFees.entryFeeBps)}, exit {bpsToPct(etf.pendingFees.exitFeeBps)}. You can sell before then at the current fees.
        </div>
      )}

      <NavHistoryCard address={etf.address} symbol={etf.symbol} />

      {me?.isManager && <ManagerPanel etf={etf} busy={busy} run={run} send={send} />}

      {etf.dividends && <DividendsCard etf={{ ...etf, dividends: etf.dividends }} busy={busy} run={run} send={send} />}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base"><Coins className="h-4 w-4" /> Test funds</CardTitle>
            <CardDescription>Gas needs Base Sepolia ETH. Test cash is free.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button className="w-full" variant="outline" disabled={!canTx} onClick={faucet}>
              {busy === 'Faucet' ? 'Minting…' : 'Get 1,000 tUSDC'}
            </Button>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader className="gap-3">
            <div role="tablist" aria-label="Trade" className="inline-flex w-fit rounded-lg border bg-card p-1 font-mono text-xs">
              {(['buy', 'sell'] as const).map((t) => (
                <button
                  key={t}
                  role="tab"
                  aria-selected={side === t}
                  onClick={() => setSide(t)}
                  className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 transition-colors ${side === t ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {t === 'buy' ? <ArrowDownToLine className="h-3.5 w-3.5" /> : <ArrowUpFromLine className="h-3.5 w-3.5" />}
                  {t === 'buy' ? `Buy ${etf.symbol}` : `Sell ${etf.symbol}`}
                </button>
              ))}
            </div>
            <CardDescription>
              {side === 'buy' ? (
                <>
                  Pay tUSDC; the ITF buys each stock at NAV by weight.
                  {etf.fees.entryFeeBps > 0 && ` ${bpsToPct(etf.fees.entryFeeBps)} entry fee.`}
                </>
              ) : (
                <>
                  Get tUSDC at NAV, or the stocks themselves (always available, even when paused).
                  {etf.fees.exitFeeBps > 0 && ` ${bpsToPct(etf.fees.exitFeeBps)} exit fee.`}
                </>
              )}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {side === 'buy' ? (
              <>
                <div className="flex gap-2">
                  <Input inputMode="decimal" aria-label="tUSDC amount" value={depositAmt} onChange={(e) => setDepositAmt(e.target.value)} />
                  <span className="self-center text-sm text-muted-foreground">tUSDC</span>
                </div>
                <Button className="w-full" disabled={!canTx || etf.paused || !(Number(depositAmt) > 0)} onClick={deposit}>
                  {busy === 'Buy' ? 'Confirm in wallet…' : 'Approve & buy'}
                </Button>
              </>
            ) : (
              <>
                <div className="flex gap-2">
                  <Input inputMode="decimal" placeholder="Shares" aria-label="Shares to sell" value={redeemAmt} onChange={(e) => setRedeemAmt(e.target.value)} />
                  <Button variant="outline" size="sm" className="self-center" disabled={!me} onClick={() => setRedeemAmt(me ? formatEther(BigInt(me.sharesWei)) : '')}>
                    Max
                  </Button>
                </div>
                {me && <p className="text-xs text-muted-foreground">You hold {qty(me.shares)} {etf.symbol} ({usd(me.valueUsd)}).</p>}
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={inKind || etf.paused} disabled={etf.paused} onChange={(e) => setInKind(e.target.checked)} />
                  Receive the stock tokens instead of tUSDC
                </label>
                <Button className="w-full" disabled={!canTx || !(Number(redeemAmt) > 0)} onClick={redeem}>
                  {busy === 'Sell' ? 'Confirm in wallet…' : 'Sell'}
                </Button>
              </>
            )}
            {trade && trade.side === side && (
              <div role="status" className="rounded-md border border-success/30 bg-success/10 px-3 py-2.5 text-sm">
                <p className="flex items-center gap-1.5 font-medium">
                  <CheckCircle2 className="h-4 w-4 text-success" /> {trade.side === 'buy' ? 'Purchase confirmed' : 'Sale confirmed'}
                </p>
                <p className="mt-1 text-muted-foreground">
                  {trade.side === 'sell'
                    ? `You sold ${qty(trade.shares)} ${etf.symbol}${trade.inKind ? ' for its stock tokens' : ''}.`
                    : Number.isFinite(trade.shares)
                      ? `You got ${qty(trade.shares)} ${etf.symbol} for ${qty(trade.paid, 2)} tUSDC.`
                      : `You bought ${qty(trade.paid, 2)} tUSDC of ${etf.symbol}.`}
                  {me && ` You now hold ${qty(me.shares)} ${etf.symbol} (${usd(me.valueUsd)}).`}
                </p>
                <p className="mt-1.5 flex gap-3 text-xs">
                  <a className="underline" href={explorerUrl(trade.tx, 'tx')} target="_blank" rel="noreferrer">View transaction</a>
                  <Link className="underline" href="/dashboard">See portfolio</Link>
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div>
            <CardTitle>Holdings</CardTitle>
            <CardDescription>
              Prices are {stalest ? formatAge(stalest) : '—'} old · last rebalance{' '}
              {etf.lastRebalance ? new Date(etf.lastRebalance * 1000).toLocaleString() : 'never'}
            </CardDescription>
            <StalePriceNote ageSec={stalest} />
          </div>
        </CardHeader>
        <CardContent className="space-y-6 overflow-x-auto">
          {etf.totalValueUsd > 0 && <HoldingsAllocation holdings={etf.holdings} />}
          <table className="w-full text-sm">
            <thead className="text-left font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">Stock</th>
                <th className="py-2 pr-4 text-right font-medium">Target</th>
                <th className="py-2 pr-4 text-right font-medium">Actual</th>
                <th className="py-2 pr-4 text-right font-medium">Price</th>
                <th className="py-2 pr-4 text-right font-medium">Held</th>
                <th className="py-2 text-right font-medium">Value</th>
              </tr>
            </thead>
            <tbody>
              {etf.holdings.map((h) => (
                <tr key={h.token} className="border-b last:border-0">
                  <td className="py-2 pr-4">
                    <div className="flex items-center gap-2">
                      {h.iconUrl && <img src={h.iconUrl} alt="" width={24} height={24} className="rounded-full" />}
                      <Link href={`/dashboard/stocks/${encodeURIComponent(h.symbol)}`} className="group">
                        <div className="font-medium group-hover:text-brand">{h.symbol}</div>
                        <div className="text-xs text-muted-foreground">{h.name}</div>
                      </Link>
                    </div>
                  </td>
                  <td className="py-2 pr-4 text-right tabular-nums">{bpsToPct(h.targetWeightBps)}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">{etf.totalValueUsd > 0 ? bpsToPct(h.actualWeightBps) : '—'}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">{usd(h.priceUsd)}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">{qty(h.balance)}</td>
                  <td className="py-2 text-right tabular-nums">{usd(h.valueUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Activity</CardTitle>
          <CardDescription>Buys, sells, rebalances and changes to this ITF, from the chain.</CardDescription>
        </CardHeader>
        <CardContent>
          <ActivityFeed etfs={[etf.address]} you={account} limit={25} refreshKey={status} empty="No activity recorded yet. Buys and changes show up here once confirmed." />
        </CardContent>
      </Card>

      <p className="text-xs text-muted-foreground">
        Testnet only. Test tokens have no value and are not offers of any security. Managers are community members, not
        BEAVII. The protocol keeps {bpsToPct(etf.protocolFeeBps, 0)} of fees.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- manager

type SendVault = (functionName: string, args?: readonly unknown[]) => Promise<string>;

interface ManagerPanelProps {
  etf: EtfDetail;
  busy: string | null;
  run: (label: string, fn: () => Promise<string | undefined>) => Promise<void>;
  send: SendVault;
}

function ManagerPanel({ etf, busy, run, send }: ManagerPanelProps) {
  const [weights, setWeights] = useState<Record<string, string>>({});
  const [newStock, setNewStock] = useState('');
  const [mgmt, setMgmt] = useState('');
  const [entry, setEntry] = useState('');
  const [exit, setExit] = useState('');

  useEffect(() => {
    setWeights(Object.fromEntries(etf.holdings.map((h) => [h.token, (h.targetWeightBps / 100).toFixed(2)])));
    setMgmt((etf.fees.managementFeeBps / 100).toFixed(2));
    setEntry((etf.fees.entryFeeBps / 100).toFixed(2));
    setExit((etf.fees.exitFeeBps / 100).toFixed(2));
    // reset editors only when the onchain config changes
     
  }, [etf.address, JSON.stringify(etf.holdings.map((h) => [h.token, h.targetWeightBps])), JSON.stringify(etf.fees)]);

  const bps = (s: string) => Math.round(Number(s || 0) * 100);
  const totalBps = Object.values(weights).reduce((a, w) => a + bps(w), 0);
  const changed = etf.holdings.some((h) => bps(weights[h.token] ?? '0') !== h.targetWeightBps);
  const useDraft = changed && totalBps === 10_000;
  const previewTargets = Object.fromEntries(etf.holdings.map((h) => [h.token, useDraft ? bps(weights[h.token] ?? '0') : h.targetWeightBps]));
  const drift = Math.max(0, ...etf.holdings.map((h) => Math.abs(h.actualWeightBps - h.targetWeightBps)));
  const listed = useListedStocks();
  const imports = useImportedAssets();
  const [importError, setImportError] = useState<string | null>(null);
  const held = new Set(etf.holdings.map((h) => h.token.toLowerCase()));
  const match = useMemo(() => {
    const q = newStock.trim().toLowerCase();
    if (q && looksLikeAddress(q)) {
      return [...ASSETS, ...imports.assets].find((s) => s.address && !held.has(s.address.toLowerCase()) && (s.mainnetAddress?.toLowerCase() === q || s.address.toLowerCase() === q));
    }
    return q ? [...ASSETS, ...imports.assets].find((s) => s.address && !held.has(s.address.toLowerCase()) && (s.symbol.toLowerCase() === q || s.testSymbol.toLowerCase() === q)) : undefined;
     
  }, [newStock, etf.holdings, imports.assets]);
  const notListed = Boolean(match && !match.imported && listed && !listed.has(match.address.toLowerCase()));
  const candidate = notListed ? undefined : match;

  const next = { managementFeeBps: bps(mgmt), entryFeeBps: bps(entry), exitFeeBps: bps(exit) };
  const feeTooHigh =
    next.managementFeeBps > FEE_LIMITS.managementBps || next.entryFeeBps > FEE_LIMITS.entryBps || next.exitFeeBps > FEE_LIMITS.exitBps;
  const isIncrease =
    next.managementFeeBps > etf.fees.managementFeeBps || next.entryFeeBps > etf.fees.entryFeeBps || next.exitFeeBps > etf.fees.exitFeeBps;
  const feesChanged = JSON.stringify(next) !== JSON.stringify(etf.fees);
  const canApplyPending = Boolean(etf.pendingFees && Date.now() / 1000 >= etf.pendingFeesEta);
  const keepPct = 1 - etf.protocolFeeBps / 10_000;
  const yearly = etf.totalValueUsd * (etf.fees.managementFeeBps / 10_000) * keepPct;
  const accruedUsd = etf.accruedFeeShares * etf.navPerShare * keepPct;

  return (
    <Card className="border-primary/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Scale className="h-5 w-5" /> Manager console</CardTitle>
        <CardDescription>
          Fees arrive as {etf.symbol} shares in {short(etf.feeRecipient)}. Sell them like any holder to cash out.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Earned to date" value={usd(etf.managerFeesUsd)} sub="at value when paid" />
          <Stat label="Accruing now" value={usd(accruedUsd, 4)} sub="not yet minted" />
          <Stat label="Run rate" value={`${usd(yearly)}/yr`} sub={`at today's AUM, after ${bpsToPct(etf.protocolFeeBps, 0)} protocol share`} />
          <Stat
            label="Fees paid to"
            value={short(etf.feeRecipient)}
            sub={etf.account && etf.feeRecipient.toLowerCase() === etf.account.address.toLowerCase() ? 'this wallet' : 'another address'}
          />
        </div>
        <Button variant="outline" size="sm" disabled={!!busy || etf.accruedFeeShares === 0} onClick={() => run('Collect fees', () => send('accrueFees'))}>
          {busy === 'Collect fees' ? 'Collecting…' : 'Collect accrued fees'}
        </Button>

        <div className="space-y-3">
          <h3 className="font-semibold">Earnings over time</h3>
          <FeeEarnings etf={etf.address} earnedOnchainUsd={etf.managerFeesUsd} />
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="space-y-3">
            <h3 className="font-semibold">Weights &amp; rebalancing</h3>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted-foreground">Presets:</span>
              {PRESETS.map((p) => {
                const next = presetWeights(p.id, etf.holdings);
                return (
                  <Button key={p.id} type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" title={p.hint} disabled={!next || !!busy} onClick={() => next && setWeights(next)}>
                    {p.label}
                  </Button>
                );
              })}
            </div>
            <div className="divide-y rounded-md border">
              {etf.holdings.map((h) => (
                <div key={h.token} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <span className="flex-1 font-medium">{h.symbol}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">now {bpsToPct(h.actualWeightBps)}</span>
                  <Input
                    inputMode="decimal"
                    className="h-8 w-20 text-right tabular-nums"
                    aria-label={`${h.symbol} target weight`}
                    value={weights[h.token] ?? ''}
                    onChange={(e) => setWeights({ ...weights, [h.token]: e.target.value })}
                  />
                  <span className="text-muted-foreground">%</span>
                </div>
              ))}
              <div className="flex justify-between px-3 py-2 text-sm">
                <span className="text-muted-foreground">Total (set an asset to 0% to drop it)</span>
                <span className={`font-medium tabular-nums ${totalBps === 10_000 ? '' : 'text-destructive'}`}>{(totalBps / 100).toFixed(2)}%</span>
              </div>
            </div>
            <div className="flex gap-2">
              <Input placeholder="Ticker (AMDc, tSOL) or Base token address" aria-label="Add asset by ticker or Base address" value={newStock} onChange={(e) => setNewStock(e.target.value)} />
              <Button
                variant="outline"
                disabled={!candidate || !!busy || etf.holdings.length >= FEE_LIMITS.maxAssets}
                onClick={() => run(`Add ${candidate!.testSymbol}`, async () => { const h = await send('addAsset', [candidate!.address, 0]); setNewStock(''); return h; })}
              >
                Add
              </Button>
            </div>
            {!match && looksLikeAddress(newStock) && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={imports.importing || !imports.enabled || !!busy}
                  onClick={async () => {
                    setImportError(null);
                    try {
                      await imports.importToken(newStock.trim(), etf.account?.address);
                    } catch (e) {
                      setImportError((e as Error).message);
                    }
                  }}
                >
                  {imports.importing ? 'Importing… (about 30s)' : 'Import this Base token'}
                </Button>
                <span className="text-xs text-muted-foreground">Needs a DEX pool with $50k+ liquidity, 3+ days old.</span>
              </div>
            )}
            {importError && <p className="text-xs text-destructive">{importError}</p>}
            {notListed && <p className="text-xs text-destructive">{match!.testSymbol} isn&apos;t listed on the exchange yet, so an ITF can&apos;t hold it.</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={!!busy || !changed || totalBps !== 10_000}
                onClick={() =>
                  run('Save weights', () => {
                    const rows = etf.holdings.map((h) => [h.token, bps(weights[h.token] ?? '0')] as const);
                    return send('setWeights', [rows.map((r) => r[0]), rows.map((r) => r[1])]);
                  })
                }
              >
                {busy === 'Save weights' ? 'Saving…' : 'Save weights'}
              </Button>
              <Button variant="outline" disabled={!!busy || etf.paused} onClick={() => run('Rebalance', () => send('rebalance'))}>
                {busy === 'Rebalance' ? 'Rebalancing…' : `Rebalance (drift ${bpsToPct(drift)})`}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">Rebalancing trades at NAV, so it doesn&apos;t change the fund&apos;s value. Prices must be under 7 days old; the protocol agent syncs them on a schedule.</p>
          </div>

          <div className="space-y-3">
            <h3 className="font-semibold">Fees</h3>
            <div className="grid grid-cols-3 gap-2">
              {[
                ['Mgmt / yr', mgmt, setMgmt, FEE_LIMITS.managementBps],
                ['Entry', entry, setEntry, FEE_LIMITS.entryBps],
                ['Exit', exit, setExit, FEE_LIMITS.exitBps],
              ].map(([label, value, set, max]) => (
                <div key={label as string} className="space-y-1">
                  <Label className="text-xs">{label as string}</Label>
                  <div className="flex items-center gap-1">
                    <Input inputMode="decimal" className="h-8 tabular-nums" value={value as string} onChange={(e) => (set as (v: string) => void)(e.target.value.replace(/[^0-9.]/g, ''))} />
                    <span className="text-xs text-muted-foreground">%</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">max {(max as number) / 100}%</p>
                </div>
              ))}
            </div>
            <Button
              disabled={!!busy || !feesChanged || feeTooHigh}
              onClick={() => run(isIncrease ? 'Schedule fee change' : 'Lower fees', () => send('setFees', [next]))}
            >
              {isIncrease ? `Schedule increase (${FEE_LIMITS.timelockDays}-day notice)` : 'Lower fees now'}
            </Button>
            {etf.pendingFees && (
              <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                <span>
                  Queued: {bpsToPct(etf.pendingFees.managementFeeBps)} / {bpsToPct(etf.pendingFees.entryFeeBps)} / {bpsToPct(etf.pendingFees.exitFeeBps)}
                </span>
                <Button size="sm" variant="outline" disabled={!!busy || !canApplyPending} onClick={() => run('Apply fees', () => send('applyPendingFees'))}>
                  {canApplyPending ? 'Apply' : `Ready ${new Date(etf.pendingFeesEta * 1000).toLocaleDateString()}`}
                </Button>
              </div>
            )}
            <div className="border-t pt-3">
              <Button
                variant={etf.paused ? 'outline' : 'destructive'}
                size="sm"
                disabled={!!busy}
                onClick={() => run(etf.paused ? 'Unpause' : 'Pause', () => send(etf.paused ? 'emergencyUnpause' : 'emergencyPause'))}
              >
                {etf.paused ? 'Unpause ITF' : 'Pause deposits'}
              </Button>
              <p className="mt-1 text-xs text-muted-foreground">Pausing stops buys, cash sales and rebalancing. Holders can still sell for the stock tokens.</p>
            </div>
          </div>
        </div>

        {etf.dividends && <ManagerDividends etf={{ ...etf, dividends: etf.dividends }} busy={busy} run={run} send={send} />}

        <div className="space-y-3 border-t pt-6">
          <h3 className="font-semibold">Rebalance preview</h3>
          {changed && totalBps !== 10_000 && (
            <p className="text-xs text-destructive">Your edits add up to {(totalBps / 100).toFixed(2)}%, so this shows the saved weights. Make them total 100% to preview them.</p>
          )}
          <RebalancePreview holdings={etf.holdings} targetBps={previewTargets} draft={useDraft} />
        </div>
      </CardContent>
    </Card>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card>
      <CardContent>
        <p className="eyebrow">{label}</p>
        <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums">{value}</p>
        {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
      </CardContent>
    </Card>
  );
}
