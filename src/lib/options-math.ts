/**
 * Black-Scholes and listing rules for StockOptions, mirrored from contracts/OptionMath.sol and StockOptions.sol.
 * Float math (the contract uses 18-decimal fixed point); the two agree to well under a cent per share, far inside the
 * pool spread. The UI uses this for the option chain grid; trades still use the contract's own `quote`.
 * Safe for client and server (viem only).
 */
import { encodeAbiParameters, keccak256, type Address } from 'viem';

export const YEAR_SECONDS = 365 * 24 * 3600;
const WEEK = 7 * 24 * 3600;
const EXPIRY_OFFSET = 24 * 3600 + 21 * 3600; // Friday 21:00 UTC (the unix epoch was a Thursday)

/** Platform fee schedule (StockOptions._tradeFee / _exerciseSplit). */
export interface OptionFees {
  takerFeeBps: number; // of underlying notional, per trade
  exerciseFeeBps: number; // of notional, on a positive payout
  feeCapBps: number; // max share of the option's value
  minTradeFee: number; // USD floor per trade
}

export const DEFAULT_OPTION_FEES: OptionFees = { takerFeeBps: 3, exerciseFeeBps: 2, feeCapBps: 1250, minTradeFee: 0.02 };

/** Platform fee on a buy or sell: max(floor, min(notional * taker, value * cap)). A sale's fee never exceeds its proceeds. */
export function tradeFee(notional: number, value: number, fees: OptionFees = DEFAULT_OPTION_FEES, side: 'buy' | 'sell' = 'buy') {
  const fee = Math.max(fees.minTradeFee, Math.min((notional * fees.takerFeeBps) / 10_000, (value * fees.feeCapBps) / 10_000));
  return side === 'sell' ? Math.min(fee, value) : fee;
}

/** Platform fee on exercise: min(notional * exercise, payout * cap); zero when the option expired worthless. */
export function exerciseFee(notional: number, payout: number, fees: OptionFees = DEFAULT_OPTION_FEES) {
  if (payout <= 0) return 0;
  return Math.min((notional * fees.exerciseFeeBps) / 10_000, (payout * fees.feeCapBps) / 10_000);
}

/** Contract defaults; the API overrides these with live values from the chain. */
export interface OptionParams {
  spreadBps: number;
  minPremiumBps: number;
  riskFreeRate: number; // 0.04 = 4%
  tradingCutoff: number; // seconds
  maxExpiry: number; // seconds
  moneynessBandBps: number;
}

export const DEFAULT_OPTION_PARAMS: OptionParams = {
  spreadBps: 300,
  minPremiumBps: 5,
  riskFreeRate: 0.04,
  tradingCutoff: 24 * 3600,
  maxExpiry: 35 * 24 * 3600,
  moneynessBandBps: 5000,
};

/** Standard normal CDF, Abramowitz & Stegun 26.2.17: same approximation as OptionMath.ncdf. */
export function ncdf(x: number): number {
  if (x > 40) return 1;
  if (x < -40) return 0;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.2316419 * ax);
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const upper = 1 - 0.3989422804014327 * Math.exp((-ax * ax) / 2) * poly;
  return x < 0 ? 1 - upper : upper;
}

/** Black-Scholes call per share. t in years. */
export function bsCall(spot: number, strike: number, vol: number, t: number, rate: number): number {
  if (t <= 0 || vol <= 0) return Math.max(spot - strike, 0);
  const df = Math.exp(-rate * t);
  const vst = vol * Math.sqrt(t);
  const d1 = (Math.log(spot / strike) + (rate + (vol * vol) / 2) * t) / vst;
  const d2 = d1 - vst;
  return Math.max(spot * ncdf(d1) - strike * df * ncdf(d2), 0);
}

export function bsPut(spot: number, strike: number, vol: number, t: number, rate: number): number {
  if (t <= 0 || vol <= 0) return Math.max(strike - spot, 0);
  return Math.max(bsCall(spot, strike, vol, t, rate) - spot + strike * Math.exp(-rate * t), 0);
}

/** Value of the pool's option: puts as usual, calls capped at a payout of `strike` (a K/2K call spread). */
export function cappedValue(isCall: boolean, spot: number, strike: number, vol: number, t: number, rate: number): number {
  if (!isCall) return bsPut(spot, strike, vol, t, rate);
  const v = Math.max(bsCall(spot, strike, vol, t, rate) - bsCall(spot, 2 * strike, vol, t, rate), 0);
  return Math.min(v, strike);
}

/** Payout per share at settlement price `settle`. */
export function payoutPerShare(isCall: boolean, settle: number, strike: number): number {
  return isCall ? Math.min(Math.max(settle - strike, 0), strike) : Math.max(strike - settle, 0);
}

export interface OptionQuote {
  fair: number; // USD per share
  ask: number; // what a buyer pays per share
  bid: number; // what a seller receives per share
  collateral: number; // USD the pool locks per share
  delta: number; // of the capped option, per share
}

/** Indicative per-share quote, matching StockOptions._quote. */
export function quoteOption(
  isCall: boolean,
  spot: number,
  strike: number,
  vol: number,
  secondsToExpiry: number,
  params: OptionParams = DEFAULT_OPTION_PARAMS,
): OptionQuote {
  const t = Math.max(secondsToExpiry, 0) / YEAR_SECONDS;
  const fair = cappedValue(isCall, spot, strike, vol, t, params.riskFreeRate);
  const ask = Math.min(Math.max(fair * (1 + params.spreadBps / 10_000), (strike * params.minPremiumBps) / 10_000), strike);
  const bid = fair * (1 - params.spreadBps / 10_000);
  // Finite-difference delta (1 bp bump) so the cap on calls is reflected.
  const h = spot * 1e-4;
  const delta = (cappedValue(isCall, spot + h, strike, vol, t, params.riskFreeRate) - cappedValue(isCall, spot - h, strike, vol, t, params.riskFreeRate)) / (2 * h);
  return { fair, ask, bid, collateral: strike, delta };
}

/** Listed strike increment for a strike level, matching StockOptions.strikeStep. */
export function strikeStep(strike: number): number {
  if (strike < 10) return 0.25;
  if (strike < 50) return 0.5;
  if (strike < 100) return 1;
  if (strike < 250) return 2.5;
  if (strike < 500) return 5;
  if (strike < 1000) return 10;
  return 25;
}

/**
 * `count` listed strikes either side of spot (so 2*count+1 in all), each on the contract's strike grid and inside the
 * moneyness band. Strikes are spaced at a multiple of the grid step so the chain spans roughly ±15%.
 */
export function strikeLadder(spot: number, count = 6, params: OptionParams = DEFAULT_OPTION_PARAMS): number[] {
  if (!(spot > 0)) return [];
  const band = params.moneynessBandBps / 10_000;
  const lo = spot * (1 - band);
  const hi = spot * (1 + band);
  const step = strikeStep(spot);
  const spacing = step * Math.max(1, Math.round((spot * 0.025) / step));
  const atm = Math.round(spot / spacing) * spacing;
  const out: number[] = [];
  for (let i = -count; i <= count; i++) {
    const k = Number((atm + i * spacing).toFixed(8));
    if (k <= 0 || k < lo || k > hi) continue;
    // The grid step depends on the strike's own level, so re-check it (e.g. 97.5 is not on the $1 grid below $100).
    const s = strikeStep(k);
    if (Math.abs(k / s - Math.round(k / s)) > 1e-9) continue;
    out.push(k);
  }
  return out;
}

/** Listed expiries (Fridays 21:00 UTC) still open for trading, nearest first, as unix seconds. */
export function listedExpiries(nowSec: number, params: OptionParams = DEFAULT_OPTION_PARAMS): number[] {
  const out: number[] = [];
  let e = Math.floor((nowSec - EXPIRY_OFFSET) / WEEK) * WEEK + EXPIRY_OFFSET;
  while (e <= nowSec + params.maxExpiry) {
    if (e > nowSec + params.tradingCutoff) out.push(e);
    e += WEEK;
  }
  return out;
}

export function isListedExpiry(expiry: number) {
  return expiry % WEEK === EXPIRY_OFFSET;
}

/** Same id the contract derives: keccak256(abi.encode(underlying, strike, expiry, isCall)). */
export function optionSeriesId(underlying: string, strike8: bigint, expiry: number | bigint, isCall: boolean): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }],
        [underlying as Address, strike8, BigInt(expiry), isCall],
      ),
    ),
  );
}

/** Strike as the contract's 8-decimal integer. */
export const toStrike8 = (strike: number) => BigInt(Math.round(strike * 1e8));

export function breakeven(isCall: boolean, strike: number, premiumPerShare: number) {
  return isCall ? strike + premiumPerShare : strike - premiumPerShare;
}

/** Default implied vols for the NAV-priced stocks (rough 1y realised levels; the agent can update them onchain). */
export const DEFAULT_VOLS: Record<string, number> = {
  AAPLc: 0.28,
  MSFTc: 0.26,
  NVDAc: 0.5,
  GOOGLc: 0.32,
  AMZNc: 0.34,
  METAc: 0.4,
  TSLAc: 0.6,
  ANTc: 0.55,
  CRCLc: 0.9,
  SNDKc: 0.7,
  MSTRc: 0.8,
  INTCc: 0.5,
  SPCXc: 0.6,
};

export function formatExpiry(expiry: number) {
  return new Date(expiry * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// ---------------------------------------------------------------- analytics (Greeks, expected move, POP, payoff)

export interface Greeks {
  delta: number; // per share, per $1 move
  gamma: number; // delta change per $1 move
  theta: number; // value change per calendar day
  vega: number; // value change per 1 volatility point (0.01)
}

/** Vanilla Black-Scholes Greeks per share. */
export function greeks(isCall: boolean, spot: number, strike: number, vol: number, t: number, rate: number): Greeks {
  if (t <= 0 || vol <= 0) {
    const itm = isCall ? spot > strike : spot < strike;
    return { delta: itm ? (isCall ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 };
  }
  const sqrtT = Math.sqrt(t);
  const d1 = (Math.log(spot / strike) + (rate + (vol * vol) / 2) * t) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  const pdf = Math.exp((-d1 * d1) / 2) / Math.sqrt(2 * Math.PI);
  const df = Math.exp(-rate * t);
  const callTheta = (-spot * pdf * vol) / (2 * sqrtT) - rate * strike * df * ncdf(d2);
  const putTheta = (-spot * pdf * vol) / (2 * sqrtT) + rate * strike * df * ncdf(-d2);
  return {
    delta: isCall ? ncdf(d1) : ncdf(d1) - 1,
    gamma: pdf / (spot * vol * sqrtT),
    theta: (isCall ? callTheta : putTheta) / 365,
    vega: (spot * pdf * sqrtT) / 100,
  };
}

/** One-standard-deviation move by expiry (about 68% of outcomes land inside ± this). */
export function expectedMove(spot: number, vol: number, t: number) {
  return spot * vol * Math.sqrt(Math.max(t, 0));
}

/** Risk-neutral probability the stock finishes above `level` at expiry. */
export function probAbove(spot: number, level: number, vol: number, t: number, rate: number) {
  if (t <= 0 || vol <= 0) return spot > level ? 1 : 0;
  if (level <= 0) return 1;
  const d2 = (Math.log(spot / level) + (rate - (vol * vol) / 2) * t) / (vol * Math.sqrt(t));
  return ncdf(d2);
}

/** One leg of a position or strategy. `premium` is per share, paid (long) or received (short), fees included. */
export interface Leg {
  isCall: boolean;
  strike: number;
  side: 'long' | 'short';
  size: number; // shares
  premium: number;
  /** Pool options cap a call's payout at its strike; book (covered) calls are uncapped. */
  capped?: boolean;
}

export function legPayoff(leg: Leg, priceAtExpiry: number) {
  let intrinsic = leg.isCall ? Math.max(priceAtExpiry - leg.strike, 0) : Math.max(leg.strike - priceAtExpiry, 0);
  if (leg.isCall && leg.capped) intrinsic = Math.min(intrinsic, leg.strike);
  const sign = leg.side === 'long' ? 1 : -1;
  return sign * (intrinsic - leg.premium) * leg.size;
}

export function payoffAt(legs: Leg[], priceAtExpiry: number) {
  return legs.reduce((sum, l) => sum + legPayoff(l, priceAtExpiry), 0);
}

export interface StrategyStats {
  maxProfit: number; // Infinity when unbounded
  maxLoss: number; // positive number; Infinity when unbounded
  breakevens: number[];
  pop: number; // probability of any profit at expiry
  curve: { price: number; pnl: number }[];
}

/**
 * P&L at expiry across prices (±5 standard deviations), max profit/loss, breakevens, and probability of profit
 * under the same lognormal model the prices come from.
 */
export function strategyStats(legs: Leg[], spot: number, vol: number, t: number, rate: number, points = 241): StrategyStats {
  const sd = Math.max(vol * Math.sqrt(Math.max(t, 1 / 365)), 0.02);
  const lo = spot * Math.exp(-5 * sd);
  const hi = spot * Math.exp(5 * sd);
  const strikes = legs.map((l) => l.strike).filter((k) => k > lo && k < hi);
  const grid = Array.from({ length: points }, (_, i) => lo * Math.pow(hi / lo, i / (points - 1)));
  const prices = [...new Set([...grid, ...strikes])].sort((a, b) => a - b);
  const curve = prices.map((price) => ({ price, pnl: payoffAt(legs, price) }));

  // Unbounded when the payoff still slopes at the edges: up for uncapped long calls, down for uncapped short calls.
  const upSlope = legs.reduce((s, l) => s + (l.isCall && !l.capped ? (l.side === 'long' ? l.size : -l.size) : 0), 0);
  const pnls = curve.map((c) => c.pnl);
  const atZero = payoffAt(legs, 0);
  const maxProfit = upSlope > 1e-12 ? Infinity : Math.max(...pnls, atZero);
  const maxLoss = upSlope < -1e-12 ? Infinity : Math.max(0, -Math.min(...pnls, atZero));

  const breakevens: number[] = [];
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1];
    const b = curve[i];
    if ((a.pnl < 0 && b.pnl >= 0) || (a.pnl >= 0 && b.pnl < 0)) {
      breakevens.push(a.price + ((0 - a.pnl) * (b.price - a.price)) / (b.pnl - a.pnl || 1));
    }
  }

  // POP: sum the probability mass of each price interval whose midpoint is profitable.
  let pop = 0;
  const edges = [0, ...prices.slice(0, -1).map((p, i) => Math.sqrt(p * prices[i + 1])), Infinity];
  for (let i = 0; i < prices.length; i++) {
    if (payoffAt(legs, prices[i]) <= 0) continue;
    const pLo = edges[i] === 0 ? 1 : probAbove(spot, edges[i], vol, t, rate);
    const pHi = edges[i + 1] === Infinity ? 0 : probAbove(spot, edges[i + 1], vol, t, rate);
    pop += pLo - pHi;
  }
  return { maxProfit, maxLoss, breakevens, pop: Math.min(Math.max(pop, 0), 1), curve };
}

export type StrategyKey =
  | 'long-call'
  | 'long-put'
  | 'covered-call'
  | 'cash-secured-put'
  | 'bull-call-spread'
  | 'bear-put-spread'
  | 'long-straddle'
  | 'long-strangle'
  | 'iron-condor';

export const STRATEGIES: Record<StrategyKey, { name: string; outlook: string; risk: 'defined' | 'undefined'; summary: string }> = {
  'long-call': { name: 'Long call', outlook: 'Bullish', risk: 'defined', summary: 'Pay a premium for the upside above the strike.' },
  'long-put': { name: 'Long put', outlook: 'Bearish', risk: 'defined', summary: 'Pay a premium to profit if the stock falls below the strike.' },
  'covered-call': { name: 'Covered call', outlook: 'Neutral to bullish', risk: 'defined', summary: 'Lock a share and sell a call on it: collect premium, give up gains above the strike.' },
  'cash-secured-put': { name: 'Cash-secured put', outlook: 'Neutral to bullish', risk: 'defined', summary: 'Lock the strike in cash and sell a put: collect premium, pay if the stock falls below the strike.' },
  'bull-call-spread': { name: 'Bull call spread', outlook: 'Bullish', risk: 'defined', summary: 'Buy a call, sell a higher call: cheaper upside, capped at the higher strike.' },
  'bear-put-spread': { name: 'Bear put spread', outlook: 'Bearish', risk: 'defined', summary: 'Buy a put, sell a lower put: cheaper downside bet, capped at the lower strike.' },
  'long-straddle': { name: 'Long straddle', outlook: 'Big move either way', risk: 'defined', summary: 'Buy a call and a put at the same strike.' },
  'long-strangle': { name: 'Long strangle', outlook: 'Big move either way', risk: 'defined', summary: 'Buy an out-of-the-money call and put: cheaper than a straddle, needs a bigger move.' },
  'iron-condor': { name: 'Iron condor', outlook: 'Range-bound', risk: 'defined', summary: 'Sell a put spread and a call spread around the price: collect premium if it stays in the range.' },
};

/**
 * Legs for a preset strategy on a strike ladder (ascending) around `spot`. `price(isCall, strike, side)` supplies the
 * per-share premium each leg would trade at (ask for longs, bid for shorts).
 */
export function buildStrategy(
  key: StrategyKey,
  strikes: number[],
  spot: number,
  size: number,
  price: (isCall: boolean, strike: number, side: 'long' | 'short') => number,
): Leg[] {
  if (!strikes.length) return [];
  const atmIdx = strikes.reduce((best, k, i) => (Math.abs(k - spot) < Math.abs(strikes[best] - spot) ? i : best), 0);
  const at = (offset: number) => strikes[Math.min(Math.max(atmIdx + offset, 0), strikes.length - 1)];
  const leg = (isCall: boolean, strike: number, side: 'long' | 'short', capped = side === 'long'): Leg => ({
    isCall,
    strike,
    side,
    size,
    premium: price(isCall, strike, side),
    capped: isCall && capped,
  });
  const legs = presetLegs(key, at, leg);
  // A capped pool call stops protecting above 2x its strike, so when a strategy sells a call every call leg must be an
  // uncapped (order book) call, or the "defined risk" would be unbounded above 2K.
  if (legs.some((l) => l.isCall && l.side === 'short')) for (const l of legs) l.capped = false;
  return legs;
}

function presetLegs(
  key: StrategyKey,
  at: (offset: number) => number,
  leg: (isCall: boolean, strike: number, side: 'long' | 'short', capped?: boolean) => Leg,
): Leg[] {
  switch (key) {
    case 'long-call':
      return [leg(true, at(0), 'long')];
    case 'long-put':
      return [leg(false, at(0), 'long')];
    case 'covered-call':
      return [leg(true, at(1), 'short', false)];
    case 'cash-secured-put':
      return [leg(false, at(-1), 'short')];
    case 'bull-call-spread':
      return [leg(true, at(0), 'long'), leg(true, at(2), 'short', false)];
    case 'bear-put-spread':
      return [leg(false, at(0), 'long'), leg(false, at(-2), 'short')];
    case 'long-straddle':
      return [leg(true, at(0), 'long'), leg(false, at(0), 'long')];
    case 'long-strangle':
      return [leg(true, at(2), 'long'), leg(false, at(-2), 'long')];
    case 'iron-condor':
      return [leg(false, at(-3), 'long'), leg(false, at(-1), 'short'), leg(true, at(1), 'short', false), leg(true, at(3), 'long')];
  }
}
