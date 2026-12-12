'use client';

import { useCallback, useEffect, useState } from 'react';
import { formatUnits, parseUnits } from 'viem';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CASH_TOKEN, DESK_ADDRESS, explorerUrl, type TestStock } from '@/config/base-sepolia';
import { b20Abi, deskAbi } from '@/lib/abis/client';
import { txErrorMessage, useInjectedWallet } from '@/hooks/use-injected-wallet';

type Side = 'buy' | 'sell';
type Quote = { out: bigint; fee: bigint; price: bigint };

/** Accept up to 0.5% worse than the quote, in case the agent pushes a new price between quote and fill. */
const SLIPPAGE_BPS = BigInt(50);
const BPS = BigInt(10_000);

const fmt = (v: bigint, decimals: number, max = 4) => Number(formatUnits(v, decimals)).toLocaleString('en-US', { maximumFractionDigits: max });
const fmtUsd = (v: bigint, decimals: number) =>
  Number(formatUnits(v, decimals)).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Name of the custom error a contract read reverted with, if any. */
function revertName(e: unknown): string | undefined {
  const walk = (e as { walk?: (fn: (c: unknown) => boolean) => unknown }).walk;
  const found = walk?.((c) => (c as { name?: string })?.name === 'ContractFunctionRevertedError') as { data?: { errorName?: string } } | undefined;
  return found?.data?.errorName;
}

function quoteError(e: unknown) {
  const name = revertName(e);
  if (name === 'StalePrice') return 'The onchain price is more than 2 hours old, so the desk is paused for this stock until the next hourly price update. Try again shortly.';
  if (name === 'NotListed') return 'This token is not listed on the exchange.';
  return txErrorMessage(e);
}

/** Buy or sell a listed test token for tUSDC through the StockDesk, at the exchange's onchain price. */
export function TradePanel({ stock, onTraded }: { stock: TestStock; onTraded?: () => void }) {
  const { account, connect, read, write } = useInjectedWallet();
  const [side, setSide] = useState<Side>('buy');
  const [amount, setAmount] = useState('');
  const [balances, setBalances] = useState<{ cash: bigint; stock: bigint } | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; msg: string; tx?: string } | null>(null);

  const inToken = side === 'buy' ? { address: CASH_TOKEN.address, decimals: CASH_TOKEN.decimals, symbol: CASH_TOKEN.symbol } : { address: stock.address, decimals: stock.decimals, symbol: stock.testSymbol };
  const outDecimals = side === 'buy' ? stock.decimals : CASH_TOKEN.decimals;
  const outSymbol = side === 'buy' ? stock.testSymbol : CASH_TOKEN.symbol;

  let amountIn: bigint | null = null;
  try {
    amountIn = amount.trim() ? parseUnits(amount.trim(), inToken.decimals) : null;
  } catch {
    amountIn = null;
  }
  const balanceIn = balances ? (side === 'buy' ? balances.cash : balances.stock) : null;
  const tooMuch = amountIn != null && balanceIn != null && amountIn > balanceIn;

  const loadBalances = useCallback(async () => {
    if (!account) return setBalances(null);
    try {
      const [cash, held] = await Promise.all([
        read<bigint>({ address: CASH_TOKEN.address, abi: b20Abi, functionName: 'balanceOf', args: [account] }),
        read<bigint>({ address: stock.address, abi: b20Abi, functionName: 'balanceOf', args: [account] }),
      ]);
      setBalances({ cash, stock: held });
    } catch {
      setBalances(null);
    }
  }, [account, read, stock.address]);

  useEffect(() => {
    loadBalances();
  }, [loadBalances]);

  // Quote 300ms after the amount settles.
  const amountKey = amountIn?.toString() ?? '';
  useEffect(() => {
    setQuote(null);
    setQuoteErr(null);
    if (!amountKey || amountKey === '0') return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const [out, fee, price] = await read<readonly [bigint, bigint, bigint]>({
          address: DESK_ADDRESS,
          abi: deskAbi,
          functionName: side === 'buy' ? 'quoteBuy' : 'quoteSell',
          args: [stock.address, BigInt(amountKey)],
        });
        if (!cancelled) setQuote({ out, fee, price });
      } catch (e) {
        if (!cancelled) setQuoteErr(quoteError(e));
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [amountKey, side, read, stock.address]);

  const submit = async () => {
    if (!account) return connect();
    if (!amountIn || !quote) return;
    setStatus(null);
    try {
      const allowance = await read<bigint>({ address: inToken.address, abi: b20Abi, functionName: 'allowance', args: [account, DESK_ADDRESS] });
      if (allowance < amountIn) {
        setBusy(`Approving ${inToken.symbol}…`);
        await write({ address: inToken.address, abi: b20Abi, functionName: 'approve', args: [DESK_ADDRESS, amountIn] });
      }
      setBusy(side === 'buy' ? 'Buying…' : 'Selling…');
      const minOut = (quote.out * (BPS - SLIPPAGE_BPS)) / BPS;
      const receipt = await write({ address: DESK_ADDRESS, abi: deskAbi, functionName: side, args: [stock.address, amountIn, minOut] });
      setStatus({
        kind: 'ok',
        msg: side === 'buy' ? `Bought about ${fmt(quote.out, outDecimals)} ${stock.testSymbol}.` : `Sold for about ${fmtUsd(quote.out, outDecimals)} ${CASH_TOKEN.symbol}.`,
        tx: receipt.transactionHash,
      });
      setAmount('');
      await loadBalances();
      onTraded?.();
    } catch (e) {
      setStatus({ kind: 'err', msg: revertName(e) === 'StalePrice' ? quoteError(e) : txErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const canSubmit = !account || (amountIn != null && amountIn > BigInt(0) && quote != null && !tooMuch && !busy);

  return (
    <div className="space-y-4 rounded-lg border bg-card p-5">
      <div role="group" aria-label="Side" className="inline-flex rounded-lg border bg-background p-1 font-mono text-xs">
        {(['buy', 'sell'] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={side === s}
            onClick={() => {
              setSide(s);
              setAmount('');
              setStatus(null);
            }}
            className={`rounded-md px-4 py-1.5 capitalize ${side === s ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}`}
          >
            {s}
          </button>
        ))}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between text-xs text-muted-foreground">
          <label htmlFor="trade-amount">{side === 'buy' ? `Spend (${CASH_TOKEN.symbol})` : `Sell (${stock.testSymbol})`}</label>
          {balanceIn != null && (
            <button type="button" className="font-mono hover:text-foreground" onClick={() => setAmount(formatUnits(balanceIn, inToken.decimals))}>
              Balance {fmt(balanceIn, inToken.decimals)} · Max
            </button>
          )}
        </div>
        <Input
          id="trade-amount"
          inputMode="decimal"
          placeholder="0.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
          className="font-mono text-lg tabular-nums"
          aria-invalid={tooMuch || (amount.trim() !== '' && amountIn == null)}
        />
      </div>

      <dl className="space-y-1 font-mono text-xs">
        <div className="flex justify-between">
          <dt className="text-muted-foreground">You receive</dt>
          <dd className="tabular-nums">{quote ? `≈ ${side === 'buy' ? fmt(quote.out, outDecimals) : fmtUsd(quote.out, outDecimals)} ${outSymbol}` : '—'}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted-foreground">Price</dt>
          <dd className="tabular-nums">{quote ? `${fmtUsd(quote.price, 8)} / ${stock.testSymbol}` : '—'}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted-foreground">Fee</dt>
          <dd className="tabular-nums">{quote ? fmtUsd(quote.fee, CASH_TOKEN.decimals) : '—'}</dd>
        </div>
      </dl>

      {tooMuch && <p className="text-xs text-destructive">More than your balance.</p>}
      {quoteErr && <p className="text-xs text-destructive">{quoteErr}</p>}

      <Button className="w-full" disabled={!canSubmit} onClick={submit}>
        {busy ?? (!account ? 'Log in to trade' : side === 'buy' ? `Buy ${stock.testSymbol}` : `Sell ${stock.testSymbol}`)}
      </Button>

      {status && (
        <p role="status" className={`text-sm ${status.kind === 'ok' ? 'text-success' : 'text-destructive'}`}>
          {status.msg}
          {status.tx && (
            <a className="ml-2 underline" href={explorerUrl(status.tx, 'tx')} target="_blank" rel="noreferrer">
              View transaction
            </a>
          )}
        </p>
      )}
      <p className="text-[11px] text-muted-foreground">
        Fills at the onchain price, up to {Number(SLIPPAGE_BPS) / 100}% worse if it updates before your trade lands. Out of {CASH_TOKEN.symbol}? Use the test-token button above.
      </p>
    </div>
  );
}
