'use client';

import { useEffect, useMemo, useState } from 'react';
import { parseEther, parseUnits } from 'viem';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { CASH_TOKEN } from '@/config/base-sepolia';
import { b20Abi, optionsBookAbi } from '@/lib/abis/client';
import type { ContractCall } from '@/hooks/use-injected-wallet';
import type { BookResponse } from '@/hooks/use-options-book';
import { planRoll, type BookOrder } from '@/lib/options-combo';
import { YEAR_SECONDS, bsCall, bsPut, formatExpiry, optionSeriesId, toStrike8, type OptionParams } from '@/lib/options-math';

export interface BookSeriesRef {
  underlying: string;
  testSymbol: string;
  decimals: number;
  strike: number;
  expiry: number;
  isCall: boolean;
}

interface Props {
  account: string;
  selected: BookSeriesRef | null;
  spots: Record<string, { spot: number | null; vol: number | null }>; // by lowercased underlying address
  params: OptionParams;
  now: number;
  read: <T = unknown>(call: ContractCall) => Promise<T>;
  write: (call: ContractCall) => Promise<{ transactionHash: string }>;
  run: (label: string, fn: () => Promise<string | undefined>) => Promise<void>;
  busy: string | null;
  book: BookResponse | null;
  /** Latest listed expiry the book accepts (for rolling). */
  maxExpiry: number;
}

const usd = (n: number | null | undefined, max = 2) =>
  n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: max });
const num = (n: number, max = 4) => n.toLocaleString('en-US', { maximumFractionDigits: max });
const signed = (n: number) => `${n >= 0 ? '+' : '−'}${usd(Math.abs(n))}`;
const pnlClass = (n: number) => (Math.abs(n) < 0.005 ? '' : n > 0 ? 'text-success' : 'text-destructive');
const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);
const E18 = 10n ** 18n;

/** Model value per share of a book option: plain Black-Scholes (book calls are not capped). */
const modelValue = (isCall: boolean, spot: number, strike: number, vol: number, t: number, rate: number) =>
  isCall ? bsCall(spot, strike, vol, t, rate) : bsPut(spot, strike, vol, t, rate);

/** Peer-to-peer order book: write covered calls / cash-secured puts, post and fill limit orders, manage shorts. */
export function OrderBookPanel({ account, selected, spots, params, now, read, write, run, busy, book, maxExpiry }: Props) {
  const [side, setSide] = useState<'buy' | 'sell'>('sell');
  const [size, setSize] = useState('0.1');
  const [price, setPrice] = useState('');
  const [writeNew, setWriteNew] = useState(true);

  const seriesId = selected ? optionSeriesId(selected.underlying, toStrike8(selected.strike), selected.expiry, selected.isCall).toString() : null;
  const orders = useMemo(() => (book?.orders ?? []).filter((o) => o.seriesId === seriesId), [book, seriesId]);
  const asks = orders.filter((o) => !o.isBuy).sort((a, b) => a.price - b.price);
  const bids = orders.filter((o) => o.isBuy).sort((a, b) => b.price - a.price);
  const myPos = book?.user?.positions.find((p) => p.seriesId === seriesId);
  const heldLong = Number(myPos?.long ?? 0);
  const mkt = selected ? spots[selected.underlying.toLowerCase()] : undefined;
  const fair =
    selected && mkt?.spot && mkt.vol
      ? modelValue(selected.isCall, mkt.spot, selected.strike, mkt.vol, Math.max(selected.expiry - now, 0) / YEAR_SECONDS, params.riskFreeRate)
      : null;

  useEffect(() => {
    if (fair != null) setPrice(fair.toFixed(2));
  }, [seriesId]);

  const fees = book?.fees;
  const sizeNum = Number(size) || 0;
  const priceNum = Number(price) || 0;
  const writing = side === 'sell' && (writeNew || heldLong < sizeNum);
  const collateralText = selected
    ? selected.isCall
      ? `${num(sizeNum)} ${selected.testSymbol} (one share per call)`
      : `${usd(sizeNum * selected.strike)} tUSDC (the strike per put)`
    : '—';
  const takerFee = (s: number, cash: number) => (fees ? Math.min(Math.max(s * fees.openFeePerShare, fees.minFee), fees.maxFee, cash) : 0);

  const approve = async (token: string, amount: bigint) => {
    const c = { address: token, abi: b20Abi };
    if ((await read<bigint>({ ...c, functionName: 'allowance', args: [account, book!.address] })) < amount) {
      await write({ ...c, functionName: 'approve', args: [book!.address, amount] });
    }
  };
  const bookCall = async (functionName: string, args: readonly unknown[]) =>
    (await write({ address: book!.address!, abi: optionsBookAbi, functionName, args })).transactionHash;

  /** Collateral the book will pull to write `sz` options of the selected series (rounded up like the contract). */
  const approveCollateral = async (sz: bigint) => {
    if (!selected) return;
    if (selected.isCall) await approve(selected.underlying, ceilDiv(sz * 10n ** BigInt(selected.decimals), E18));
    else await approve(CASH_TOKEN.address, ceilDiv(sz * toStrike8(selected.strike) * 10n ** BigInt(CASH_TOKEN.decimals), 10n ** 26n));
  };

  const post = () =>
    run(side === 'buy' ? 'Post bid' : writing ? 'Write and post ask' : 'Post ask', async () => {
      if (!selected) throw new Error('Pick an option first.');
      const sz = parseEther(size);
      const px = parseUnits(price, CASH_TOKEN.decimals);
      if (side === 'buy') await approve(CASH_TOKEN.address, ceilDiv(sz * px, E18));
      else if (writing) await approveCollateral(sz);
      return bookCall('postOrder', [selected.underlying, toStrike8(selected.strike), BigInt(selected.expiry), selected.isCall, side === 'buy', sz, px, writing]);
    });

  const fillOrder = (o: BookOrder) =>
    run(o.isBuy ? 'Sell to bid' : 'Buy from ask', async () => {
      const sz = parseEther(o.remaining);
      const px = parseUnits(o.price.toFixed(CASH_TOKEN.decimals), CASH_TOKEN.decimals);
      if (o.isBuy) {
        const writeFirst = heldLong < Number(o.remaining);
        if (writeFirst) await approveCollateral(sz);
        const cash = (sz * px) / E18;
        const fee = writeFirst ? await read<bigint>({ address: book!.address!, abi: optionsBookAbi, functionName: 'feeFor', args: [sz, cash] }) : 0n;
        return bookCall('fill', [BigInt(o.orderId), sz, cash - fee, writeFirst]);
      }
      const cash = ceilDiv(sz * px, E18);
      const opening = Number(myPos?.short ?? 0) === 0;
      const fee = opening ? await read<bigint>({ address: book!.address!, abi: optionsBookAbi, functionName: 'feeFor', args: [sz, cash] }) : 0n;
      await approve(CASH_TOKEN.address, cash + fee);
      return bookCall('fill', [BigInt(o.orderId), sz, cash + fee, false]);
    });

  const cancel = (o: BookOrder) => run('Cancel order', () => bookCall('cancel', [BigInt(o.orderId)]));

  const seriesById = useMemo(() => new Map((book?.series ?? []).map((s) => [s.id, s])), [book]);
  const myOrders = (book?.orders ?? []).filter((o) => o.maker.toLowerCase() === account.toLowerCase());
  /** Model value per share of a book series now (intrinsic once expired or settled). */
  const valueOf = (seriesId: string) => {
    const s = seriesById.get(seriesId);
    if (!s) return null;
    const m = spots[s.underlying.toLowerCase()];
    const price = s.settlementPrice ?? m?.spot ?? null;
    if (price == null) return null;
    const intrinsic = s.isCall ? Math.max(price - s.strike, 0) : Math.max(s.strike - price, 0);
    return now >= s.expiry || !m?.vol ? intrinsic : modelValue(s.isCall, price, s.strike, m.vol, (s.expiry - now) / YEAR_SECONDS, params.riskFreeRate);
  };
  const positions = (book?.user?.positions ?? [])
    .map((p) => {
      const s = seriesById.get(p.seriesId);
      if (!s) return null;
      const long = Number(p.long);
      const short = Number(p.short);
      const spreadShort = Number(p.spreadShort ?? 0);
      const expired = now >= s.expiry;
      const v = valueOf(p.seriesId);
      // A spread short's hedge is locked in the book, so its value is counted here (its cost shows on the hedge's row).
      const hedgeV = p.spreadHedgeId ? valueOf(p.spreadHedgeId) : 0;
      const pnl = v != null && hedgeV != null ? p.cashFlowUsd + (long - short - spreadShort) * v + spreadShort * hedgeV : null;
      return { p, s, long, short, spreadShort, expired, pnl };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  /** Roll to the same strike one week later, closing and reopening in one transaction. */
  const roll = (pos: (typeof positions)[number]) =>
    run('Roll', async () => {
      const { p, s, long, short } = pos;
      const nextExpiry = s.expiry + 7 * 86_400;
      if (nextExpiry > maxExpiry) throw new Error('The next weekly expiry is not listed yet.');
      const target = { seriesId: optionSeriesId(s.underlying, toStrike8(s.strike), nextExpiry, s.isCall).toString(), isCall: s.isCall, strike: s.strike };
      const r = planRoll({ seriesId: p.seriesId, long, short }, target, book!.orders, book!.fees, account);
      if (!r.ok) throw new Error(`Can't roll yet: ${r.reason}. Post an order for the ${formatExpiry(nextExpiry)} ${s.strike} ${s.isCall ? 'call' : 'put'} first.`);
      const units = (usdAmt: number) => BigInt(Math.round(usdAmt * 10 ** CASH_TOKEN.decimals));
      await approve(CASH_TOKEN.address, units(r.cashNeeded * 1.01 + 0.01));
      if (r.stockNeeded > 0) await approve(s.underlying, ceilDiv(parseEther(r.stockNeeded.toFixed(18)) * 10n ** BigInt(s.decimals), E18) + 1n);
      const sz = parseEther(r.size.toFixed(18));
      const legs = r.legs.map((l) => ({ orderId: BigInt(l.orderId), size: sz, writeFirst: l.writeFirst, hedgeId: 0n }));
      return bookCall('fillMany', [legs, units(r.net - Math.abs(r.net) * 0.01 - 0.01)]);
    });

  if (!book) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          Order book <Badge variant="outline">Write &amp; trade with other users</Badge>
        </CardTitle>
        <CardDescription>
          Sell options you write (covered calls lock one share each and are not capped; cash-secured puts lock the strike), or
          buy and sell at your own price. Only a trade that opens a position and takes an existing order pays the platform fee
          ({fees ? `${usd(fees.openFeePerShare)} per share, min ${usd(fees.minFee)}, max ${usd(fees.maxFee)}` : '—'}). Closing,
          posting orders and exercise are free.
        </CardDescription>
        {!book.deployed && <p className="text-sm text-muted-foreground">{book.hint}</p>}
      </CardHeader>
      {book.deployed && (
        <CardContent className="space-y-6">
          {selected ? (
            <div className="grid gap-6 lg:grid-cols-2">
              <div>
                <p className="eyebrow mb-2">
                  {selected.testSymbol} {num(selected.strike, 2)} {selected.isCall ? 'call' : 'put'} · {formatExpiry(selected.expiry)}
                  {fair != null && <span className="ml-2 normal-case tracking-normal text-muted-foreground">model value {usd(fair)}</span>}
                </p>
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
                    <tr className="border-b">
                      <th className="py-1 font-medium">Side</th>
                      <th className="py-1 text-right font-medium">Price / share</th>
                      <th className="py-1 text-right font-medium">Size</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {[...asks].reverse().map((o) => (
                      <tr key={o.orderId} className="border-b">
                        <td className="py-1.5 text-destructive">Ask</td>
                        <td className="py-1.5 text-right">{usd(o.price)}</td>
                        <td className="py-1.5 text-right">{num(Number(o.remaining))}</td>
                        <td className="py-1.5 text-right">
                          {o.maker.toLowerCase() === account.toLowerCase() ? (
                            <span className="text-xs text-muted-foreground">yours</span>
                          ) : (
                            <Button size="sm" variant="outline" className="h-7" disabled={!account || Boolean(busy)} onClick={() => fillOrder(o)}>
                              Buy
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {!asks.length && !bids.length && (
                      <tr>
                        <td colSpan={4} className="py-4 text-center text-muted-foreground">No orders yet. Post the first one.</td>
                      </tr>
                    )}
                    {bids.map((o) => (
                      <tr key={o.orderId} className="border-b last:border-0">
                        <td className="py-1.5 text-success">Bid</td>
                        <td className="py-1.5 text-right">{usd(o.price)}</td>
                        <td className="py-1.5 text-right">{num(Number(o.remaining))}</td>
                        <td className="py-1.5 text-right">
                          {o.maker.toLowerCase() === account.toLowerCase() ? (
                            <span className="text-xs text-muted-foreground">yours</span>
                          ) : (
                            <Button size="sm" variant="outline" className="h-7" disabled={!account || Boolean(busy)} onClick={() => fillOrder(o)}>
                              {heldLong >= Number(o.remaining) ? 'Sell' : 'Write & sell'}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {asks.length > 0 && bids.length > 0 && (
                  <p className="mt-2 text-xs text-muted-foreground">Spread {usd(asks[0].price - bids[0].price)} per share.</p>
                )}
              </div>

              <div className="space-y-3">
                <div className="flex gap-1" role="group" aria-label="Order side">
                  {(['buy', 'sell'] as const).map((s) => (
                    <Button key={s} size="sm" className="flex-1" variant={side === s ? 'default' : 'outline'} onClick={() => setSide(s)}>
                      {s === 'buy' ? 'Post a bid (buy)' : 'Post an ask (sell)'}
                    </Button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="book-size">Size (shares)</Label>
                    <Input id="book-size" inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value.replace(/[^0-9.]/g, ''))} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="book-price">Limit price per share</Label>
                    <Input id="book-price" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ''))} />
                  </div>
                </div>
                {side === 'sell' && (
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={writing} disabled={heldLong < sizeNum} onChange={(e) => setWriteNew(e.target.checked)} />
                    Write new options (sell to open){heldLong > 0 ? ` · you hold ${num(heldLong)}` : ''}
                  </label>
                )}
                <dl className="grid grid-cols-2 gap-y-1 text-sm tabular-nums">
                  <dt className="text-muted-foreground">{side === 'buy' ? 'Cash escrowed' : 'Premium if filled'}</dt>
                  <dd className="text-right">{usd(sizeNum * priceNum)}</dd>
                  {writing && (
                    <>
                      <dt className="text-muted-foreground">Collateral locked</dt>
                      <dd className="text-right">{collateralText}</dd>
                      <dt className="text-muted-foreground">Most you can lose</dt>
                      <dd className="text-right text-destructive">
                        {selected?.isCall
                          ? 'Gains above the strike on the locked shares'
                          : `−${usd(Math.max(sizeNum * selected!.strike - sizeNum * priceNum, 0))}`}
                      </dd>
                    </>
                  )}
                  <dt className="text-muted-foreground">Platform fee</dt>
                  <dd className="text-right">Free to post (takers pay {usd(takerFee(sizeNum, sizeNum * priceNum))} to open against it)</dd>
                </dl>
                <Button className="w-full" disabled={!account || Boolean(busy) || !(sizeNum >= 0.001) || !(priceNum > 0)} onClick={post}>
                  {side === 'buy' ? 'Post bid' : writing ? 'Write & post ask' : 'Post ask'}
                </Button>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Pick an option from the chain to see its order book.</p>
          )}

          {account && (myOrders.length > 0 || positions.length > 0) && (
            <div className="grid gap-6 lg:grid-cols-2">
              <div>
                <p className="eyebrow mb-2">Your open orders</p>
                {myOrders.length ? (
                  <ul className="space-y-1 text-sm tabular-nums">
                    {myOrders.map((o) => {
                      const s = seriesById.get(o.seriesId);
                      return (
                        <li key={o.orderId} className="flex items-center justify-between gap-2 border-b py-1 last:border-0">
                          <span>
                            <span className={o.isBuy ? 'text-success' : 'text-destructive'}>{o.isBuy ? 'Bid' : 'Ask'}</span> {num(Number(o.remaining))} ×{' '}
                            {s ? `${s.testSymbol} ${num(s.strike, 2)} ${s.isCall ? 'call' : 'put'} ${formatExpiry(s.expiry)}` : 'series'} @ {usd(o.price)}
                          </span>
                          <Button size="sm" variant="ghost" className="h-7" disabled={Boolean(busy)} onClick={() => cancel(o)}>
                            Cancel
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">None.</p>
                )}
              </div>
              <div>
                <p className="eyebrow mb-2">Your order-book positions</p>
                <ul className="space-y-1 text-sm tabular-nums">
                  {positions.map((pos) => {
                    const { p, s, long, short, spreadShort, expired, pnl } = pos;
                    return (
                    <li key={p.seriesId} className="flex flex-wrap items-center justify-between gap-2 border-b py-1 last:border-0">
                      <span>
                        {s.testSymbol} {num(s.strike, 2)} {s.isCall ? 'call' : 'put'} {formatExpiry(s.expiry)} ·{' '}
                        {long > 0 && <span className="text-success">long {num(long)}</span>} {short > 0 && <span className="text-destructive">short {num(short)}</span>}{' '}
                        {spreadShort > 0 && <span className="text-destructive">spread short {num(spreadShort)}</span>}
                        {pnl != null && <span className={`ml-2 font-medium ${pnlClass(pnl)}`}>{signed(pnl)}</span>}
                      </span>
                      <span className="flex gap-1">
                        {!expired && long > 0 && short > 0 && (
                          <Button size="sm" variant="outline" className="h-7" disabled={Boolean(busy)} onClick={() => run('Close pair', () => bookCall('closePair', [BigInt(p.seriesId), parseEther(String(Math.min(long, short)))]))}>
                            Close pair
                          </Button>
                        )}
                        {expired && long > 0 && (
                          <Button size="sm" className="h-7" disabled={Boolean(busy)} onClick={() => run('Exercise', () => bookCall('exercise', [BigInt(p.seriesId), parseEther(p.long)]))}>
                            Exercise
                          </Button>
                        )}
                        {!expired && ((long > 0 && short === 0) || (short > 0 && long === 0)) && spreadShort === 0 && (
                          <Button size="sm" variant="ghost" className="h-7" disabled={Boolean(busy)} onClick={() => roll(pos)} title="Close and reopen one week later at the same strike, in one transaction">
                            Roll
                          </Button>
                        )}
                        {expired && (short > 0 || spreadShort > 0) && (
                          <Button size="sm" variant="outline" className="h-7" disabled={Boolean(busy)} onClick={() => run('Redeem collateral', () => bookCall('redeem', [BigInt(p.seriesId)]))}>
                            Redeem
                          </Button>
                        )}
                      </span>
                    </li>
                    );
                  })}
                  {!positions.length && <li className="text-muted-foreground">None.</li>}
                </ul>
                <p className="mt-2 text-xs text-muted-foreground">
                  To buy back options you wrote, just buy them: they close against your short and release your collateral. Calls
                  settle in shares of the stock, puts in tUSDC.
                </p>
              </div>
            </div>
          )}
        </CardContent>
      )}
    </Card>
  );
}
