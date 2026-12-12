'use client';

/**
 * ITF dividends: the holder card (claim, reinvest, auto-reinvest) and the manager's dividend controls (policy, payout
 * from fund assets, cash top-up). Rendered by /dashboard/etfs/[address] only for ITFs whose vault supports dividends.
 */
import { useState } from 'react';
import { parseUnits } from 'viem';
import { HandCoins } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { CASH_TOKEN } from '@/config/base-sepolia';
import { b20Abi } from '@/lib/abis/client';
import { bpsToPct, type EtfDetail, type EtfDividends } from '@/lib/etf-shared';
import { useInjectedWallet } from '@/hooks/use-injected-wallet';

type Run = (label: string, fn: () => Promise<string | undefined>) => Promise<void>;
type Send = (functionName: string, args?: readonly unknown[]) => Promise<string>;

const usd = (n: number, max = 2) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: max });
const POLICY = { accumulate: 0, distribute: 1 } as const;

export function policyLabel(d: EtfDividends) {
  return d.policy === 'distribute' ? 'Pays dividends' : 'Reinvests dividends';
}

interface Props {
  etf: EtfDetail & { dividends: EtfDividends };
  busy: string | null;
  run: Run;
  send: Send;
}

/** What every visitor sees: the policy, and for holders their claimable dividends and options. */
export function DividendsCard({ etf, busy, run, send }: Props) {
  const d = etf.dividends;
  const me = d.account;
  const canTx = Boolean(etf.account && !busy);
  const distributing = d.policy === 'distribute';

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <HandCoins className="h-4 w-4" /> Dividends
          <Badge variant="outline">{policyLabel(d)}</Badge>
        </CardTitle>
        <CardDescription>
          {distributing
            ? 'Dividends from the stocks in this ITF, plus any payouts from the manager, are split across shares. Take yours as tUSDC, or reinvest it into more shares at NAV with no entry fee.'
            : 'Dividends from the stocks in this ITF stay in the fund, so each share is worth more. There is nothing to claim. The manager can switch to paying them out.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 text-sm sm:grid-cols-3">
          <Figure label="Paid out to holders" value={usd(d.totalDistributedUsd)} />
          <Figure label="Waiting to be claimed" value={usd(d.unclaimedUsd)} />
          <Figure label="Cash in the fund" value={usd(d.reserveUsd)} sub="counts towards NAV; invested at the next rebalance" />
        </div>

        {me && (me.owedUsd > 0 || me.claimedUsd > 0 || distributing) && (
          <div className="space-y-3 rounded-md border p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <p className="eyebrow">Yours to claim</p>
                <p className="font-mono text-2xl font-medium tabular-nums">{usd(me.owedUsd, 6)}</p>
              </div>
              {me.claimedUsd > 0 && <p className="text-xs text-muted-foreground">Taken so far: {usd(me.claimedUsd)}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={!canTx || me.owedUsd === 0} onClick={() => run('Claim dividends', () => send('claimDividends'))}>
                {busy === 'Claim dividends' ? 'Claiming…' : `Claim as ${CASH_TOKEN.symbol}`}
              </Button>
              <Button size="sm" variant="outline" disabled={!canTx || me.owedUsd === 0 || etf.paused} onClick={() => run('Reinvest dividends', () => send('reinvestDividends'))}>
                {busy === 'Reinvest dividends' ? 'Reinvesting…' : `Reinvest into ${etf.symbol}`}
              </Button>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={me.autoReinvest}
                disabled={!canTx}
                onChange={(e) => run(e.target.checked ? 'Turn on auto-reinvest' : 'Turn off auto-reinvest', () => send('setAutoReinvest', [e.target.checked]))}
              />
              <span>
                Auto-reinvest
                <span className="block text-xs text-muted-foreground">
                  The protocol agent reinvests your dividends into {etf.symbol} once a day. You can still claim before it runs.
                </span>
              </span>
            </label>
            {me.owedUsd > 0 && !distributing && (
              <p className="text-xs text-muted-foreground">These were paid out before the ITF switched to reinvesting. They stay yours to claim or reinvest.</p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** Manager console section: dividend policy, payout from fund assets, top-up from the manager's wallet. */
export function ManagerDividends({ etf, busy, run, send }: Props) {
  const d = etf.dividends;
  const { account, read, write } = useInjectedWallet();
  const [payoutPct, setPayoutPct] = useState('1');
  const [topUp, setTopUp] = useState('');
  const distributing = d.policy === 'distribute';
  const payoutBps = Math.round(Number(payoutPct || 0) * 100);
  const payoutOk = payoutBps > 0 && payoutBps <= d.maxPayoutBps;
  const nowSec = Date.now() / 1000;
  const coolingDown = d.nextPayoutAt > nowSec;
  const topUpOk = Number(topUp) > 0 && etf.totalShares > 0;

  const fund = () =>
    run('Send dividend', async () => {
      const amount = parseUnits(topUp, CASH_TOKEN.decimals);
      const cash = { address: CASH_TOKEN.address, abi: b20Abi };
      if ((await read<bigint>({ ...cash, functionName: 'balanceOf', args: [account] })) < amount) {
        throw new Error(`Not enough ${CASH_TOKEN.symbol} in your wallet.`);
      }
      if ((await read<bigint>({ ...cash, functionName: 'allowance', args: [account, etf.address] })) < amount) {
        await write({ ...cash, functionName: 'approve', args: [etf.address, amount] });
      }
      const h = await send('fundDividends', [amount]);
      setTopUp('');
      return h;
    });

  return (
    <div className="space-y-4 border-t pt-6">
      <h3 className="flex items-center gap-2 font-semibold"><HandCoins className="h-4 w-4" /> Dividends</h3>
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-2">
          <Label className="text-xs">Policy</Label>
          <div className="flex gap-2">
            {(['accumulate', 'distribute'] as const).map((p) => (
              <Button
                key={p}
                size="sm"
                variant={d.policy === p ? 'default' : 'outline'}
                disabled={!!busy || d.policy === p}
                onClick={() => run(p === 'distribute' ? 'Switch to paying dividends' : 'Switch to reinvesting', () => send('setDividendPolicy', [POLICY[p]]))}
              >
                {p === 'distribute' ? 'Pay out' : 'Reinvest'}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            <strong>Reinvest</strong>: dividends stay in the fund and NAV rises. <strong>Pay out</strong>: dividends are split across holders,
            who claim them as {CASH_TOKEN.symbol}, reinvest them, or turn on auto-reinvest. Dividends already paid out stay claimable if
            you switch.
          </p>
          <p className="text-xs text-muted-foreground">
            {d.oracle
              ? 'Dividends from the underlying stocks are mirrored daily by the protocol agent.'
              : 'Mirroring of underlying-stock dividends is not switched on yet; payouts and top-ups work now.'}
          </p>
        </div>

        <div className="space-y-2">
          <Label className="text-xs">Pay out from the fund</Label>
          <div className="flex items-center gap-2">
            <Input inputMode="decimal" className="h-8 w-20 text-right tabular-nums" aria-label="Payout percent of fund" value={payoutPct} onChange={(e) => setPayoutPct(e.target.value.replace(/[^0-9.]/g, ''))} />
            <span className="text-xs text-muted-foreground">% ≈ {usd((etf.totalValueUsd * payoutBps) / 10_000)}</span>
          </div>
          <Button
            size="sm"
            disabled={!!busy || !distributing || !payoutOk || coolingDown || etf.paused}
            onClick={() => run('Pay dividend', () => send('payDividendFromFund', [BigInt(payoutBps)]))}
          >
            {busy === 'Pay dividend' ? 'Paying…' : 'Pay dividend'}
          </Button>
          <p className="text-xs text-muted-foreground">
            {!distributing
              ? 'Switch the policy to Pay out first.'
              : coolingDown
                ? `Next payout allowed ${new Date(d.nextPayoutAt * 1000).toLocaleString()}.`
                : `Sells ${payoutPct || 0}% of every holding at NAV and splits the cash across shares. NAV per share drops by the same amount. Max ${bpsToPct(d.maxPayoutBps, 0)}, once a day.`}
          </p>
        </div>

        <div className="space-y-2">
          <Label className="text-xs">Add a dividend from your wallet</Label>
          <div className="flex items-center gap-2">
            <Input inputMode="decimal" className="h-8 tabular-nums" placeholder="0.00" aria-label={`Dividend amount in ${CASH_TOKEN.symbol}`} value={topUp} onChange={(e) => setTopUp(e.target.value.replace(/[^0-9.]/g, ''))} />
            <span className="text-xs text-muted-foreground">{CASH_TOKEN.symbol}</span>
          </div>
          <Button size="sm" variant="outline" disabled={!!busy || !topUpOk} onClick={fund}>
            {busy === 'Send dividend' ? 'Sending…' : 'Send to holders'}
          </Button>
          <p className="text-xs text-muted-foreground">
            Your own {CASH_TOKEN.symbol}, a bonus for holders.{' '}
            {distributing ? 'Split across shares for holders to claim.' : 'Added to the fund, so NAV per share rises.'}
          </p>
        </div>
      </div>
    </div>
  );
}

function Figure({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <p className="eyebrow">{label}</p>
      <p className="font-mono text-lg tabular-nums">{value}</p>
      {sub && <p className="text-[11px] text-muted-foreground">{sub}</p>}
    </div>
  );
}
