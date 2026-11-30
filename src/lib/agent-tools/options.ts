/**
 * Agent tools for the StockOptions pool: fractional, cash-settled calls and puts on tokenized stocks ("micro options",
 * min size 0.001 of a share). Agents trade with their own tUSDC, or with the owner's tUSDC allowance (options go to the
 * owner), and can sell/exercise the owner's options once the owner allows it (ERC-1155 setApprovalForAll), with the
 * cash going back to the owner. Prices come from the contract (`previewBuy` / `previewSell`); the chain grid is
 * indicative Black-Scholes from options-math.
 */
import { ethers } from 'ethers';
import { NextRequest } from 'next/server';
import { CASH_TOKEN, HAS_OPTIONS, OPTIONS_ADDRESS, findStock } from '@/config/base-sepolia';
import { GET as getOptionsRoute } from '@/app/api/options/route';
import { getStockOptions } from '@/lib/options-agent';
import {
  DEFAULT_OPTION_PARAMS,
  breakeven,
  isListedExpiry,
  listedExpiries,
  optionSeriesId,
  quoteOption,
  strikeLadder,
  strikeStep,
  toStrike8,
  type OptionParams,
} from '@/lib/options-math';
import { ensureGas, withAgentLock } from '@/lib/agent-accounts/wallet';
import {
  ToolError,
  ZERO,
  cash,
  checkLimit,
  findEvent,
  fromCash,
  positiveNumber,
  revertError,
  send,
  toCash,
  whose,
  type AgentContext,
  type AgentTool,
} from './core';

const MIN_SIZE = 0.001;
const SLIPPAGE_BPS = BigInt(100); // default 1% on buys and sells
const BPS = BigInt(10_000);
const iso = (sec: number) => new Date(sec * 1000).toISOString();
const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
const wad = (v: bigint) => Number(ethers.formatEther(v));

function requireOptions() {
  if (!HAS_OPTIONS) throw new ToolError('the options pool is not deployed on this network', 503);
}

// ---------------------------------------------------------------- pool state (same data as GET /api/options)

type Underlying = { symbol: string; testSymbol: string; name: string; address: string; spot: number | null; spotAgeSec: number | null; vol: number | null };
type SeriesRow = { id: string; symbol: string | null; expiry: number; isCall: boolean; strike: number; settled: boolean; settlementPrice: number | null; payoutPerShare: number | null; openInterest: string };
type Position = SeriesRow & { size: string; costBasisUsd: number };
type OptionsState = {
  deployed: boolean;
  paused?: boolean;
  underlyings: Underlying[];
  params: OptionParams & { maxUtilizationBps: number; maxPriceAge: number };
  fees: Record<string, number>;
  pool: Record<string, number | string> | null;
  series: SeriesRow[];
  user: null | {
    cash: string;
    lpShares: string;
    lpValueUsd: number;
    lpCostBasisUsd: number;
    lpRealizedPnlUsd: number;
    realizedPnlUsd: number;
    totalTrades: number;
    positions: Position[];
  };
};

async function readOptions(address?: string): Promise<OptionsState> {
  const url = new URL('http://internal/api/options');
  if (address) url.searchParams.set('address', address);
  const res = await getOptionsRoute(new NextRequest(url));
  const body = (await res.json()) as OptionsState & { error?: string };
  if (!res.ok) throw new ToolError(body.error ?? 'failed to read the options pool', res.status);
  return body;
}

// ---------------------------------------------------------------- argument parsing

function underlyingArg(v: unknown) {
  const s = findStock(String(v ?? ''));
  if (!s?.address) throw new ToolError(`unknown stock "${String(v ?? '')}": see get_options_market for optionable stocks`);
  return s;
}

/** Unix seconds, or a date "YYYY-MM-DD" (taken as that day's 21:00 UTC expiry). Must be a listed, open expiry. */
export function expiryArg(v: unknown, params: OptionParams = DEFAULT_OPTION_PARAMS, nowSec = Math.floor(Date.now() / 1000)) {
  let e: number;
  if (typeof v === 'number' || /^\d+$/.test(String(v))) e = Number(v);
  else {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? ''));
    if (!m) throw new ToolError('expiry must be unix seconds or a date "YYYY-MM-DD"');
    e = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 21) / 1000;
  }
  const open = listedExpiries(nowSec, params);
  if (!isListedExpiry(e) || !open.includes(e)) {
    throw new ToolError(`expiry must be one of the open Friday expiries: ${open.map((x) => iso(x).slice(0, 10)).join(', ')}`);
  }
  return e;
}

/** Strike in USD on the contract's grid. */
export function strikeArg(v: unknown) {
  const k = positiveNumber(v, 'strike');
  const step = strikeStep(k);
  const strike8 = toStrike8(k);
  if (strike8 % toStrike8(step) !== ZERO) {
    const near = Math.round(k / step) * step;
    throw new ToolError(`strike ${k} is off the strike grid (step ${step} at this level): try ${near}`);
  }
  return { strike: k, strike8 };
}

export function sizeArg(v: unknown) {
  const n = positiveNumber(v, 'size');
  if (n < MIN_SIZE) throw new ToolError(`size must be at least ${MIN_SIZE} (shares of the underlying)`);
  return ethers.parseEther(n.toFixed(6));
}

const typeArg = (v: unknown) => {
  if (v !== 'call' && v !== 'put') throw new ToolError('type must be "call" or "put"');
  return v === 'call';
};

async function seriesArg(v: unknown) {
  let id: bigint;
  try {
    id = BigInt(String(v ?? ''));
  } catch {
    throw new ToolError('seriesId must be the decimal or 0x id from get_option_positions / buy_option');
  }
  const s = await getStockOptions().getSeries(id);
  if (s.underlying === ethers.ZeroAddress) throw new ToolError('unknown option series', 404);
  return {
    id,
    underlying: s.underlying as string,
    symbol: findStock(s.underlying)?.symbol ?? s.underlying,
    isCall: s.isCall as boolean,
    strike: Number(s.strike) / 1e8,
    expiry: Number(s.expiry),
    settled: s.settled as boolean,
  };
}

const describeSeries = (s: { id: bigint; symbol: string; isCall: boolean; strike: number; expiry: number }) => ({
  seriesId: s.id.toString(),
  label: `${s.symbol} ${iso(s.expiry).slice(0, 10)} ${s.strike} ${s.isCall ? 'call' : 'put'}`,
});

/** Who holds the position, and (for the owner's) that the agent may move it. */
async function holderOf(ctx: AgentContext, of: 'agent' | 'owner', id: bigint) {
  const me = ctx.wallet.address;
  const holder = of === 'owner' ? ctx.rec.owner : me;
  const options = getStockOptions();
  const [bal, approved]: [bigint, boolean] = await Promise.all([
    options.balanceOf(holder, id),
    of === 'owner' ? options.isApprovedForAll(holder, me) : Promise.resolve(true),
  ]);
  if (!approved) throw new ToolError("your owner has not allowed you to move their options (dashboard → Agents → 'Let it trade my options')", 403);
  return { holder, bal };
}

function amountArg(a: Record<string, unknown>, bal: bigint) {
  const size = a.all ? bal : sizeArg(a.size);
  if (size <= ZERO) throw new ToolError('no position in this series');
  if (size > bal) throw new ToolError(`only ${ethers.formatEther(bal)} held`);
  return size;
}

/** Options the agent wallet can send home (withdraw_to_owner with asset "option:<seriesId>"). */
export async function sendOptionToOwner(ctx: AgentContext, idRaw: string, amount: number | 'all') {
  requireOptions();
  const s = await seriesArg(idRaw);
  const me = ctx.wallet.address;
  return withAgentLock(me, async () => {
    const options = getStockOptions(ctx.wallet);
    const bal: bigint = await options.balanceOf(me, s.id);
    const size = amount === 'all' ? bal : sizeArg(amount);
    if (size <= ZERO || size > bal) throw new ToolError(`not enough of that option (has ${ethers.formatEther(bal)})`);
    const gasTopUp = await ensureGas(me);
    const r = await send(options.safeTransferFrom(me, ctx.rec.owner, s.id, size, '0x'));
    return { asset: `option:${s.id}`, ...describeSeries(s), size: ethers.formatEther(size), to: ctx.rec.owner, txHash: r.hash, gasTopUp };
  });
}

/** For the owner dashboard: may this agent move the owner's options, and its LP stake. Never throws. */
export async function optionsStatus(owner: string, agent: string) {
  if (!HAS_OPTIONS) return { deployed: false, ownerAllowsTrading: false, agentLpShares: 0 };
  try {
    const options = getStockOptions();
    const [approved, lp]: [boolean, bigint] = await Promise.all([options.isApprovedForAll(owner, agent), options.lpShares(agent)]);
    return { deployed: true, address: OPTIONS_ADDRESS, ownerAllowsTrading: approved, agentLpShares: wad(lp) };
  } catch {
    return { deployed: true, address: OPTIONS_ADDRESS, ownerAllowsTrading: false, agentLpShares: 0, error: 'could not read options state' };
  }
}

// ---------------------------------------------------------------- tools

const SYMBOL = { type: 'string', description: 'Underlying stock symbol, e.g. "NVDAc" (see get_options_market)' };
const EXPIRY = { description: 'Listed Friday expiry: "YYYY-MM-DD" or unix seconds', oneOf: [{ type: 'string' }, { type: 'integer' }] };
const STRIKE = { type: 'number', exclusiveMinimum: 0, description: 'Strike in USD, on the strike grid (get_options_market lists them)' };
const TYPE = { type: 'string', enum: ['call', 'put'] };
const SIZE = { type: 'number', minimum: MIN_SIZE, description: 'Shares of the underlying (fractional, min 0.001)' };
const SERIES = { type: 'string', description: 'Option series id (from buy_option or get_option_positions)' };
const OF = { type: 'string', enum: ['agent', 'owner'], default: 'agent', description: 'Whose position: yours, or your owner\'s (needs their permission)' };

export const OPTIONS_TOOLS: AgentTool[] = [
  {
    name: 'get_options_market',
    description:
      'Options pool overview: optionable stocks (spot, implied vol), open expiries, pool liquidity, fees and limits. With `symbol`, ' +
      'also an indicative chain (bid/ask/delta per share for calls and puts) for the next expiries. Calls pay min(S-K, K), puts K-S, cash-settled at expiry.',
    kind: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: SYMBOL,
        expiry: EXPIRY,
        strikes: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: 'Strikes each side of spot' },
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const st = await readOptions();
      const now = Math.floor(Date.now() / 1000);
      const expiries = listedExpiries(now, st.params);
      const base = {
        deployed: st.deployed,
        paused: st.paused ?? false,
        pool: st.pool,
        params: st.params,
        fees: st.fees,
        expiries: expiries.map((e) => ({ expiry: e, date: iso(e).slice(0, 10), tradingClosesAt: iso(e - st.params.tradingCutoff) })),
        underlyings: st.underlyings
          .filter((u) => u.vol && u.spot)
          .map((u) => ({ symbol: u.symbol, name: u.name, spot: u.spot, spotAgeSec: u.spotAgeSec, vol: u.vol })),
        openSeries: st.series.length,
      };
      if (a.symbol === undefined) return base;
      const s = underlyingArg(a.symbol);
      const u = st.underlyings.find((x) => x.address.toLowerCase() === s.address.toLowerCase());
      if (!u?.spot || !u.vol) throw new ToolError(`${s.symbol} has no options (no spot or implied vol)`);
      const exps = a.expiry !== undefined ? [expiryArg(a.expiry, st.params, now)] : expiries.slice(0, 2);
      const count = Math.min(Math.max(Number(a.strikes) || 5, 1), 10);
      const chain = exps.map((e) => ({
        expiry: e,
        date: iso(e).slice(0, 10),
        strikes: strikeLadder(u.spot!, count, st.params).map((k) => {
          const c = quoteOption(true, u.spot!, k, u.vol!, e - now, st.params);
          const p = quoteOption(false, u.spot!, k, u.vol!, e - now, st.params);
          return {
            strike: k,
            call: { bid: r4(c.bid), ask: r4(c.ask), delta: r4(c.delta) },
            put: { bid: r4(p.bid), ask: r4(p.ask), delta: r4(p.delta) },
          };
        }),
      }));
      return {
        ...base,
        underlying: { symbol: u.symbol, name: u.name, spot: u.spot, vol: u.vol, spotAgeSec: u.spotAgeSec },
        chain,
        seriesOpen: st.series.filter((x) => x.symbol === u.symbol),
        note: 'Per-share prices are indicative; quote_option returns the exact on-chain cost including the platform fee.',
      };
    },
  },
  {
    name: 'quote_option',
    description: 'Exact on-chain cost to buy an option right now (premium + platform fee), with breakeven, max payout and delta.',
    kind: 'read',
    inputSchema: {
      type: 'object',
      properties: { symbol: SYMBOL, strike: STRIKE, expiry: EXPIRY, type: TYPE, size: { ...SIZE, default: 1 } },
      required: ['symbol', 'strike', 'expiry', 'type'],
      additionalProperties: false,
    },
    run: async (a) => {
      requireOptions();
      const s = underlyingArg(a.symbol);
      const { strike, strike8 } = strikeArg(a.strike);
      const expiry = expiryArg(a.expiry);
      const isCall = typeArg(a.type);
      const size = a.size === undefined ? ethers.parseEther('1') : sizeArg(a.size);
      const options = getStockOptions();
      const id = optionSeriesId(s.address, strike8, expiry, isCall);
      try {
        const [q, cost, series, vol] = await Promise.all([
          options.quote(s.address, strike8, expiry, isCall),
          options.previewBuy(s.address, strike8, expiry, isCall, size),
          options.getSeries(id),
          options.volatility(s.address),
        ]);
        const spot = Number(q.spot) / 1e8;
        const shares = wad(size);
        const premium = fromCash(cost[0]);
        const fee = fromCash(cost[1]);
        const perShare = (premium + fee) / shares;
        return {
          seriesId: id.toString(),
          label: `${s.symbol} ${iso(expiry).slice(0, 10)} ${strike} ${isCall ? 'call' : 'put'}`,
          seriesExists: series.underlying !== ethers.ZeroAddress,
          spot,
          vol: wad(vol),
          size: shares,
          perShare: { fair: r4(wad(q.fairPerUnit)), ask: r4(wad(q.askPerUnit)), bid: r4(wad(q.bidPerUnit)) },
          premiumUsd: premium,
          feeUsd: fee,
          totalCostUsd: r4(premium + fee),
          breakeven: r4(breakeven(isCall, strike, perShare)),
          maxPayoutUsd: r4(strike * shares),
          maxLossUsd: r4(premium + fee),
          delta: r4(quoteOption(isCall, spot, strike, wad(vol), Number(q.timeToExpiry)).delta * shares),
          expiresAt: iso(expiry),
          tradingClosesAt: iso(expiry - DEFAULT_OPTION_PARAMS.tradingCutoff),
        };
      } catch (e) {
        throw revertError(e);
      }
    },
  },
  {
    name: 'buy_option',
    description:
      'Buy a call or put from the pool. fundsFrom "agent" pays from your tUSDC (option stays with you); "owner" pays from the ' +
      "owner's tUSDC allowance and the option goes to the owner. Reverts if the cost exceeds maxCostUsd (default: quote + 1%).",
    kind: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: SYMBOL,
        strike: STRIKE,
        expiry: EXPIRY,
        type: TYPE,
        size: SIZE,
        maxCostUsd: { type: 'number', exclusiveMinimum: 0, description: 'Most tUSDC to pay in total (premium + fee)' },
        fundsFrom: { type: 'string', enum: ['agent', 'owner'], default: 'agent' },
      },
      required: ['symbol', 'strike', 'expiry', 'type', 'size'],
      additionalProperties: false,
    },
    run: async (a, ctx) => {
      requireOptions();
      const s = underlyingArg(a.symbol);
      const { strike, strike8 } = strikeArg(a.strike);
      const expiry = expiryArg(a.expiry);
      const isCall = typeArg(a.type);
      const size = sizeArg(a.size);
      const fromOwner = whose(a.fundsFrom) === 'owner';
      const { wallet, rec } = ctx;
      const me = wallet.address;
      const options = getStockOptions(wallet);
      const [premium, fee]: bigint[] = await options.previewBuy(s.address, strike8, expiry, isCall, size).catch((e: unknown) => {
        throw revertError(e);
      });
      const quoted = premium + fee;
      const maxCost = a.maxCostUsd !== undefined ? toCash(positiveNumber(a.maxCostUsd, 'maxCostUsd')) : (quoted * (BPS + SLIPPAGE_BPS)) / BPS + BigInt(1);
      if (quoted > maxCost) throw new ToolError(`costs ${fromCash(quoted)} ${CASH_TOKEN.symbol} now, above maxCostUsd ${fromCash(maxCost)}`);
      checkLimit(ctx, fromCash(maxCost));
      return withAgentLock(me, async () => {
        const token = cash(wallet);
        const txs: Record<string, string> = {};
        if (fromOwner) {
          const [allowed, bal]: bigint[] = await Promise.all([token.allowance(rec.owner, me), token.balanceOf(rec.owner)]);
          if (allowed < maxCost) throw new ToolError(`owner allows you to spend only ${fromCash(allowed)} ${CASH_TOKEN.symbol} (need ${fromCash(maxCost)})`, 403);
          if (bal < maxCost) throw new ToolError(`owner has only ${fromCash(bal)} ${CASH_TOKEN.symbol}`);
        } else {
          const bal: bigint = await token.balanceOf(me);
          if (bal < maxCost) throw new ToolError(`your wallet has only ${fromCash(bal)} ${CASH_TOKEN.symbol} (need ${fromCash(maxCost)}); ask your owner to fund ${me}`);
        }
        const gasTopUp = await ensureGas(me);
        if (fromOwner) txs.pullFromOwner = (await send(token.transferFrom(rec.owner, me, maxCost))).hash;
        let paid = ZERO;
        let id = ZERO;
        try {
          if ((await token.allowance(me, OPTIONS_ADDRESS)) < maxCost) txs.approve = (await send(token.approve(OPTIONS_ADDRESS, ethers.MaxUint256))).hash;
          const r = await send(options.buy(s.address, strike8, expiry, isCall, size, maxCost));
          txs.buy = r.hash;
          const ev = findEvent(r, OPTIONS_ADDRESS, options.interface, 'Bought');
          id = ev.args.id as bigint;
          paid = (ev.args.premium as bigint) + (ev.args.fee as bigint);
        } catch (e) {
          if (fromOwner) txs.refundOwner = await send(token.transfer(rec.owner, maxCost)).then((r) => r.hash, () => 'failed: use withdraw_to_owner');
          const err = revertError(e);
          throw new ToolError(`${err.message}${txs.refundOwner ? ` (refund: ${txs.refundOwner})` : ''}`, err.status);
        }
        if (fromOwner) {
          try {
            if (maxCost > paid) txs.refundUnused = (await send(token.transfer(rec.owner, maxCost - paid))).hash;
            txs.deliverToOwner = (await send(options.safeTransferFrom(me, rec.owner, id, size, '0x'))).hash;
          } catch (e) {
            throw new ToolError(`bought, but could not deliver to the owner (${(e as Error).message}); it is in the agent wallet: withdraw_to_owner asset "option:${id}"`, 502);
          }
        }
        return {
          ...describeSeries({ id, symbol: s.symbol, isCall, strike, expiry }),
          size: ethers.formatEther(size),
          paidUsd: fromCash(paid),
          heldBy: fromOwner ? rec.owner : me,
          expiresAt: iso(expiry),
          txs,
          gasTopUp,
        };
      });
    },
  },
  {
    name: 'sell_option',
    description:
      'Sell an option back to the pool before trading closes (24h before expiry). of "agent" sells yours (cash stays with you); ' +
      '"owner" sells your owner\'s (needs their permission; cash goes to them). Pass size or all: true. minProceedsUsd defaults to quote - 1%.',
    kind: 'write',
    inputSchema: {
      type: 'object',
      properties: { seriesId: SERIES, size: SIZE, all: { type: 'boolean' }, of: OF, minProceedsUsd: { type: 'number', minimum: 0 } },
      required: ['seriesId'],
      additionalProperties: false,
    },
    run: async (a, ctx) => {
      requireOptions();
      const s = await seriesArg(a.seriesId);
      const of = whose(a.of);
      const { wallet, rec } = ctx;
      const me = wallet.address;
      return withAgentLock(me, async () => {
        const { holder, bal } = await holderOf(ctx, of, s.id);
        const size = amountArg(a, bal);
        const options = getStockOptions(wallet);
        const [proceeds, fee]: bigint[] = await options.previewSell(s.id, size).catch((e: unknown) => {
          throw revertError(e);
        });
        checkLimit(ctx, fromCash(proceeds + fee));
        const minOut = a.minProceedsUsd !== undefined ? toCash(Number(a.minProceedsUsd)) : (proceeds * (BPS - SLIPPAGE_BPS)) / BPS;
        const gasTopUp = await ensureGas(me);
        const txs: Record<string, string> = {};
        if (of === 'owner') txs.pullFromOwner = (await send(options.safeTransferFrom(holder, me, s.id, size, '0x'))).hash;
        let out = ZERO;
        try {
          const r = await send(options.sell(s.id, size, minOut));
          txs.sell = r.hash;
          out = findEvent(r, OPTIONS_ADDRESS, options.interface, 'Sold').args.proceeds as bigint;
        } catch (e) {
          if (of === 'owner') txs.returnToOwner = await send(options.safeTransferFrom(me, holder, s.id, size, '0x')).then((r) => r.hash, () => `failed: withdraw_to_owner asset "option:${s.id}"`);
          throw revertError(e);
        }
        if (of === 'owner' && out > ZERO) {
          try {
            txs.deliverToOwner = (await send(cash(wallet).transfer(rec.owner, out))).hash;
          } catch (e) {
            throw new ToolError(`sold for ${fromCash(out)} ${CASH_TOKEN.symbol} but could not deliver it to the owner (${(e as Error).message}); use withdraw_to_owner`, 502);
          }
        }
        return { ...describeSeries(s), sold: ethers.formatEther(size), proceedsUsd: fromCash(out), cashHeldBy: of === 'owner' ? rec.owner : me, txs, gasTopUp };
      });
    },
  },
  {
    name: 'exercise_option',
    description:
      'Collect the cash payout of an expired option (settles the series first if needed; burns worthless ones too). of "agent" or ' +
      '"owner" (needs permission; payout goes to the owner). Pass size or all: true.',
    kind: 'write',
    inputSchema: {
      type: 'object',
      properties: { seriesId: SERIES, size: SIZE, all: { type: 'boolean' }, of: OF },
      required: ['seriesId'],
      additionalProperties: false,
    },
    run: async (a, ctx) => {
      requireOptions();
      const s = await seriesArg(a.seriesId);
      if (Date.now() / 1000 < s.expiry) throw new ToolError(`not expired until ${iso(s.expiry)}: use sell_option before trading closes`);
      const of = whose(a.of);
      const { wallet, rec } = ctx;
      const me = wallet.address;
      return withAgentLock(me, async () => {
        const { holder, bal } = await holderOf(ctx, of, s.id);
        const size = amountArg(a, bal);
        const options = getStockOptions(wallet);
        const gasTopUp = await ensureGas(me);
        const txs: Record<string, string> = {};
        if (of === 'owner') txs.pullFromOwner = (await send(options.safeTransferFrom(holder, me, s.id, size, '0x'))).hash;
        let payout = ZERO;
        let fee = ZERO;
        try {
          const r = await send(options.exercise(s.id, size));
          txs.exercise = r.hash;
          const ev = findEvent(r, OPTIONS_ADDRESS, options.interface, 'Exercised');
          payout = ev.args.payout as bigint;
          fee = ev.args.fee as bigint;
        } catch (e) {
          if (of === 'owner') txs.returnToOwner = await send(options.safeTransferFrom(me, holder, s.id, size, '0x')).then((r) => r.hash, () => `failed: withdraw_to_owner asset "option:${s.id}"`);
          throw revertError(e);
        }
        if (of === 'owner' && payout > ZERO) {
          try {
            txs.deliverToOwner = (await send(cash(wallet).transfer(rec.owner, payout))).hash;
          } catch (e) {
            throw new ToolError(`exercised for ${fromCash(payout)} ${CASH_TOKEN.symbol} but could not deliver it to the owner (${(e as Error).message}); use withdraw_to_owner`, 502);
          }
        }
        return { ...describeSeries(s), exercised: ethers.formatEther(size), payoutUsd: fromCash(payout), feeUsd: fromCash(fee), cashHeldBy: of === 'owner' ? rec.owner : me, txs, gasTopUp };
      });
    },
  },
  {
    name: 'get_option_positions',
    description:
      'Option positions of you and/or your owner, marked to the current bid, with cost basis, unrealized and realized P&L, LP stake, ' +
      'and what to do with each (sell, hold, exercise).',
    kind: 'read',
    inputSchema: { type: 'object', properties: { of: { type: 'string', enum: ['agent', 'owner', 'both'], default: 'both' } }, additionalProperties: false },
    run: async (a, ctx) => {
      const who = a.of === 'agent' || a.of === 'owner' ? [a.of] : ['agent', 'owner'];
      const now = Math.floor(Date.now() / 1000);
      const out: Record<string, unknown> = {};
      for (const w of who) {
        const address = w === 'owner' ? ctx.rec.owner : ctx.wallet.address;
        const st = await readOptions(address);
        if (!st.user) {
          out[w] = { address, positions: [], note: st.deployed ? undefined : 'options pool not deployed' };
          continue;
        }
        const positions = st.user.positions.map((p) => {
          const size = Number(p.size);
          const u = st.underlyings.find((x) => x.symbol === p.symbol);
          const closesAt = p.expiry - st.params.tradingCutoff;
          let status: string;
          let valueUsd: number | null = null;
          if (now >= p.expiry) {
            status = p.settled ? 'expired and settled: exercise_option to collect' : 'expired: exercise_option after the next price sync';
            if (p.payoutPerShare != null) valueUsd = p.payoutPerShare * size;
          } else if (now >= closesAt) {
            status = 'trading closed: hold until expiry, then exercise_option';
            if (u?.spot) valueUsd = (p.isCall ? Math.min(Math.max(u.spot - p.strike, 0), p.strike) : Math.max(p.strike - u.spot, 0)) * size;
          } else {
            status = 'open: sell_option or hold';
            if (u?.spot && u.vol) valueUsd = quoteOption(p.isCall, u.spot, p.strike, u.vol, p.expiry - now, st.params).bid * size;
          }
          return {
            seriesId: p.id,
            label: `${p.symbol} ${iso(p.expiry).slice(0, 10)} ${p.strike} ${p.isCall ? 'call' : 'put'}`,
            size,
            costBasisUsd: r4(p.costBasisUsd),
            markUsd: valueUsd == null ? null : r4(valueUsd),
            unrealizedPnlUsd: valueUsd == null ? null : r4(valueUsd - p.costBasisUsd),
            expiresAt: iso(p.expiry),
            tradingClosesAt: iso(closesAt),
            status,
          };
        });
        out[w] = {
          address,
          cash: Number(st.user.cash),
          realizedPnlUsd: st.user.realizedPnlUsd,
          totalTrades: st.user.totalTrades,
          lp: { shares: Number(st.user.lpShares), valueUsd: st.user.lpValueUsd, costBasisUsd: st.user.lpCostBasisUsd, realizedPnlUsd: st.user.lpRealizedPnlUsd },
          positions,
        };
      }
      return out;
    },
  },
  {
    name: 'options_liquidity',
    description:
      'Be the house: add your tUSDC to the options writing pool (earn the spread, carry the risk of paying out), or remove it. ' +
      'Uses your own wallet only; LP shares stay with you. Removal is limited to the pool\'s free (unlocked) cash.',
    kind: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove'] },
        amountUsd: { type: 'number', exclusiveMinimum: 0, description: 'add: tUSDC to deposit' },
        shares: { type: 'number', exclusiveMinimum: 0, description: 'remove: LP shares to redeem' },
        all: { type: 'boolean', description: 'remove: all your LP shares' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    run: async (a, ctx) => {
      requireOptions();
      const { wallet } = ctx;
      const me = wallet.address;
      const options = getStockOptions(wallet);
      return withAgentLock(me, async () => {
        const txs: Record<string, string> = {};
        try {
          if (a.action === 'add') {
            const usd = positiveNumber(a.amountUsd, 'amountUsd');
            checkLimit(ctx, usd);
            const amount = toCash(usd);
            const token = cash(wallet);
            const bal: bigint = await token.balanceOf(me);
            if (bal < amount) throw new ToolError(`your wallet has only ${fromCash(bal)} ${CASH_TOKEN.symbol}`);
            const gasTopUp = await ensureGas(me);
            if ((await token.allowance(me, OPTIONS_ADDRESS)) < amount) txs.approve = (await send(token.approve(OPTIONS_ADDRESS, ethers.MaxUint256))).hash;
            const expected: bigint = await options.addLiquidity.staticCall(amount, 0);
            const r = await send(options.addLiquidity(amount, (expected * (BPS - SLIPPAGE_BPS)) / BPS));
            txs.addLiquidity = r.hash;
            const shares = findEvent(r, OPTIONS_ADDRESS, options.interface, 'LiquidityAdded').args.shares as bigint;
            return { action: 'add', depositedUsd: usd, lpShares: wad(shares), txs, gasTopUp };
          }
          if (a.action === 'remove') {
            const held: bigint = await options.lpShares(me);
            const shares = a.all ? held : ethers.parseEther(positiveNumber(a.shares, 'shares').toFixed(18));
            if (shares <= ZERO) throw new ToolError('you have no LP shares');
            if (shares > held) throw new ToolError(`you hold only ${wad(held)} LP shares`);
            const gasTopUp = await ensureGas(me);
            const expected: bigint = await options.removeLiquidity.staticCall(shares, 0);
            const r = await send(options.removeLiquidity(shares, (expected * (BPS - SLIPPAGE_BPS)) / BPS));
            txs.removeLiquidity = r.hash;
            const amount = findEvent(r, OPTIONS_ADDRESS, options.interface, 'LiquidityRemoved').args.amount as bigint;
            return { action: 'remove', lpSharesRedeemed: wad(shares), receivedUsd: fromCash(amount), txs, gasTopUp };
          }
        } catch (e) {
          throw revertError(e);
        }
        throw new ToolError('action must be "add" or "remove"');
      });
    },
  },
];
