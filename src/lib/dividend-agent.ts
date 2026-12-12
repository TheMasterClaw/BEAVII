/**
 * Server-only: mirrors real dividends of the underlying shares onto the DividendOracle, then pays them out to ITFs on
 * the Distribute policy and runs auto-reinvest for the holders who opted in.
 *
 * Real Coinbase stock tokens don't pay cash: the issuer reinvests each dividend by raising the token's multiplier, and
 * our price feed (underlying x live multiplier) already carries that. So posting a dividend never creates value. An
 * ITF on Accumulate just notes it; one on Distribute sells that dividend's worth of its holding and pays holders.
 *
 * Source: Yahoo Finance chart events (keyless, unofficial), amount per share x the token's multiplier = per token.
 * The oracle itself skips anything implausible (future or >30-day-old ex-dates, <20 days since the last one, more than
 * 5% of the price), so a bad upstream row is dropped onchain as well as here.
 */
import { ethers } from 'ethers';
import DividendOracleJSON from '@/lib/abis/DividendOracle.json';
import { DIVIDEND_ORACLE_ADDRESS, EXCHANGE_ADDRESS, FACTORY_ADDRESS, STOCKS, findStock } from '@/config/base-sepolia';
import { fetchAllStockPrices, underlyingTicker } from '@/lib/stock-prices';
import { STOCK_VAULT_ABI, exchangeIface, getStockAgentSigner, multicall } from '@/lib/stock-vault';
import { withAgentSigner } from '@/lib/stock-agent';
import { invalidateEtfCache } from '@/lib/etf-cache';
import { planDividendPosts, type UnderlyingDividend } from '@/lib/dividends-plan';

export { planDividendPosts };

const CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart';
const POST_BATCH = 100;

const oracleIface = new ethers.Interface(DividendOracleJSON.abi as ethers.InterfaceAbi);
const vaultIface = new ethers.Interface(STOCK_VAULT_ABI);
const factoryIface = new ethers.Interface(['function allETFs() view returns (address[])', 'function dividendOracle() view returns (address)']);

/** ticker -> dividends in the last ~3 months, from Yahoo chart events. Failed tickers are just missing. */
export async function fetchUnderlyingDividends(tickers: string[], { fetchImpl = fetch, concurrency = 4 } = {}) {
  const out: Record<string, UnderlyingDividend[]> = {};
  let next = 0;
  async function worker() {
    while (next < tickers.length) {
      const ticker = tickers[next++];
      try {
        const res = await fetchImpl(`${CHART_URL}/${encodeURIComponent(ticker)}?range=3mo&interval=1d&events=div`, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        if (!res.ok) continue;
        const body = await res.json();
        const r = body?.chart?.result?.[0];
        if (r?.meta?.currency && r.meta.currency !== 'USD') continue;
        const divs = Object.values((r?.events?.dividends ?? {}) as Record<string, { amount?: number; date?: number }>);
        out[ticker] = divs
          .filter((d) => Number(d.amount) > 0 && Number(d.date) > 0)
          .map((d) => ({ exDate: Number(d.date), amount: Number(d.amount) }));
      } catch {
        /* one failed ticker should not sink the rest */
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tickers.length) }, worker));
  return out;
}

type VaultState = { address: string; distribute: boolean; tokens: string[]; autoReinvestors: string[] };

/** Every ITF on the current factory (dividends need the current vault implementation), with what it holds. */
async function readVaults(): Promise<VaultState[]> {
  const [all] = await multicall<string[]>([{ target: FACTORY_ADDRESS, iface: factoryIface, fn: 'allETFs' }]);
  const vaults = all ?? [];
  if (!vaults.length) return [];
  const res = await multicall<unknown>(
    vaults.flatMap((v) => [
      { target: v, iface: vaultIface, fn: 'dividendPolicy' },
      { target: v, iface: vaultIface, fn: 'getHoldings' },
      { target: v, iface: vaultIface, fn: 'autoReinvestors' },
    ]),
  );
  return vaults
    .map((address, i) => {
      const policy = res[i * 3] as bigint | null;
      const holdings = (res[i * 3 + 1] ?? []) as { token: string; balance: bigint }[];
      return {
        address,
        supported: policy !== null,
        distribute: policy === BigInt(1),
        tokens: holdings.filter((h) => h.balance > BigInt(0)).map((h) => h.token),
        autoReinvestors: [...((res[i * 3 + 2] ?? []) as string[])],
      };
    })
    .filter((v) => v.supported);
}

/**
 * Post new underlying dividends for every stock an ITF holds, collect them into Distribute ITFs, and reinvest for
 * auto-reinvest holders with something owed. Daily is plenty (dividends are quarterly or monthly).
 */
export async function syncDividends(opts: { fetchImpl?: typeof fetch } = {}) {
  if (!DIVIDEND_ORACLE_ADDRESS || !FACTORY_ADDRESS) throw new Error('DividendOracle not deployed (scripts/deploy-dividends.mjs)');
  const vaults = await readVaults();
  const held = [...new Set(vaults.flatMap((v) => v.tokens.map((t) => t.toLowerCase())))]
    .map((a) => findStock(a))
    .filter((s): s is NonNullable<typeof s> => Boolean(s && s.kind !== 'crypto' && !s.imported && STOCKS.includes(s)));

  // Live multipliers (they rise with every reinvested dividend); the creation-time one is the fallback.
  const live = await fetchAllStockPrices(3600).catch(() => null);
  // Per token: oracle lastExDate and exchange price; then the oracle's yield cap once.
  const state = await multicall<bigint>([
    ...held.flatMap((s) => [
      { target: DIVIDEND_ORACLE_ADDRESS, iface: oracleIface, fn: 'lastExDate', args: [s.address] },
      { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'price', args: [s.address] },
    ]),
    { target: DIVIDEND_ORACLE_ADDRESS, iface: oracleIface, fn: 'maxYieldBps' },
  ]);
  const nowSec = Math.floor(Date.now() / 1000);
  const maxYield = Number(state[held.length * 2] ?? BigInt(500)) / 10_000;
  const plan = planDividendPosts(
    held.map((s, i) => ({
      token: s.address,
      symbol: s.symbol,
      multiplier: live?.prices[s.symbol]?.multiplier ?? s.multiplier ?? 1,
      priceUsd: Number(state[i * 2 + 1] ?? BigInt(0)) / 1e8,
      lastExDate: Number(state[i * 2] ?? BigInt(0)),
    })),
    await fetchUnderlyingDividends(held.map((s) => underlyingTicker(s.symbol)), opts),
    nowSec,
    maxYield,
  );

  return withAgentSigner(async () => {
    const signer = getStockAgentSigner();
    const oracle = new ethers.Contract(DIVIDEND_ORACLE_ADDRESS, oracleIface, signer);
    const postTxs: string[] = [];
    for (let i = 0; i < plan.length; i += POST_BATCH) {
      const b = plan.slice(i, i + POST_BATCH);
      const tx = await oracle.postDividends(
        b.map((p) => p.token),
        b.map((p) => ethers.parseUnits(p.amountPerToken.toFixed(8), 8)),
        b.map((p) => p.exDate),
      );
      await tx.wait();
      postTxs.push(tx.hash);
    }

    // Pay out to Distribute ITFs now (Accumulate ones already have it in NAV), then auto-reinvest.
    const posted = new Set(plan.map((p) => p.token.toLowerCase()));
    const collected: string[] = [];
    const reinvested: { vault: string; holders: number }[] = [];
    const errors: string[] = [];
    for (const v of vaults.filter((x) => x.distribute)) {
      const vault = new ethers.Contract(v.address, vaultIface, signer);
      try {
        if (v.tokens.some((t) => posted.has(t.toLowerCase()))) {
          await (await vault.collectDividends()).wait();
          collected.push(v.address);
        }
        if (v.autoReinvestors.length) {
          const owed = await multicall<bigint>(v.autoReinvestors.map((h) => ({ target: v.address, iface: vaultIface, fn: 'dividendOf', args: [h] })));
          const due = v.autoReinvestors.filter((_, i) => (owed[i] ?? BigInt(0)) > BigInt(0));
          for (let i = 0; i < due.length; i += 50) {
            await (await vault.reinvestFor(due.slice(i, i + 50))).wait();
          }
          if (due.length) reinvested.push({ vault: v.address, holders: due.length });
        }
      } catch (e) {
        errors.push(`${v.address}: ${(e as Error).message.slice(0, 160)}`);
      }
    }
    if (postTxs.length || collected.length || reinvested.length) invalidateEtfCache();
    return {
      vaults: vaults.length,
      tokensChecked: held.length,
      posted: plan.map((p) => ({ symbol: p.symbol, exDate: new Date(p.exDate * 1000).toISOString().slice(0, 10), perToken: p.amountPerToken })),
      postTxs,
      collected,
      reinvested,
      errors,
    };
  });
}
