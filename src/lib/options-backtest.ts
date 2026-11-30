/**
 * Strategy backtester over daily closes. Every Friday it opens the chosen strategy at the listed strikes around that
 * close, priced the way the app prices it today (Black-Scholes at the stock's trailing 30-day realised vol x 1.1, the
 * pool spread, and platform fees), holds to expiry `weeks` later, and books the expiry payoff.
 * Pure functions: the API feeds it Yahoo history, tests feed it synthetic prices.
 */
import {
  DEFAULT_OPTION_FEES,
  DEFAULT_OPTION_PARAMS,
  buildStrategy,
  payoffAt,
  quoteOption,
  strikeLadder,
  tradeFee,
  type Leg,
  type StrategyKey,
} from '@/lib/options-math';

const DAY = 86_400;
const TRADING_DAYS = 252;

export interface BacktestTrade {
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  legs: Leg[];
  fees: number;
  pnl: number; // after fees, per `size`
  vol: number;
}

export interface BacktestResult {
  trades: BacktestTrade[];
  totalPnl: number;
  winRate: number;
  avgPnl: number;
  avgWin: number;
  avgLoss: number;
  maxDrawdown: number;
  best: number;
  worst: number;
  /** Total premium put at risk per trade on average (debit paid, or max loss for credit trades). */
  avgCapital: number;
  equity: { t: number; v: number }[];
}

/** Book open fee per short leg: $0.01/share, $0.02 min, $10 max (OptionsBook defaults). */
const bookFee = (size: number) => Math.min(Math.max(size * 0.01, 0.02), 10);

function trailingVol(closes: number[], end: number, window = 30) {
  if (end < window) return null;
  const rets: number[] = [];
  for (let i = end - window + 1; i <= end; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v * TRADING_DAYS);
}

export function backtest(
  closes: { t: number; v: number }[],
  key: StrategyKey,
  { weeks = 1, size = 1, volMarkup = 1.1, volFloor = 0.15 }: { weeks?: number; size?: number; volMarkup?: number; volFloor?: number } = {},
): BacktestResult {
  const px = closes.map((c) => c.v);
  const trades: BacktestTrade[] = [];
  const hold = weeks * 7 * DAY;
  let exitIdx = 0;
  for (let i = 31; i < closes.length; i++) {
    const day = new Date(closes[i].t * 1000).getUTCDay();
    if (day !== 5) continue; // enter on Friday closes
    const target = closes[i].t + hold;
    // exit at the last close on or before expiry (the Friday `weeks` later)
    while (exitIdx < closes.length - 1 && closes[exitIdx + 1].t <= target + DAY / 2) exitIdx++;
    if (closes[exitIdx].t < target - 3 * DAY || exitIdx <= i) {
      if (closes[closes.length - 1].t < target) break; // not enough future data
      continue;
    }
    const spot = px[i];
    const rv = trailingVol(px, i);
    if (rv == null) continue;
    const vol = Math.max(rv * volMarkup, volFloor);
    const secs = hold;
    const legs = buildStrategy(key, strikeLadder(spot, 6), spot, size, (isCall, k, side) => {
      const q = quoteOption(isCall, spot, k, vol, secs, DEFAULT_OPTION_PARAMS);
      return side === 'long' ? q.ask : q.bid;
    });
    if (!legs.length) continue;
    const fees = legs.reduce(
      (f, l) => f + (l.side === 'long' ? tradeFee(spot * l.size, l.premium * l.size, DEFAULT_OPTION_FEES) : bookFee(l.size)),
      0,
    );
    const exitPrice = px[exitIdx];
    trades.push({
      entryTime: closes[i].t,
      exitTime: closes[exitIdx].t,
      entryPrice: spot,
      exitPrice,
      legs,
      fees,
      pnl: payoffAt(legs, exitPrice) - fees,
      vol,
    });
  }

  const pnls = trades.map((t) => t.pnl);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p <= 0);
  let cum = 0;
  let peak = 0;
  let maxDrawdown = 0;
  const equity = trades.map((t) => {
    cum += t.pnl;
    peak = Math.max(peak, cum);
    maxDrawdown = Math.max(maxDrawdown, peak - cum);
    return { t: t.exitTime, v: cum };
  });
  const capital = trades.map((t) => {
    const debit = t.legs.reduce((s, l) => s + (l.side === 'long' ? 1 : -1) * l.premium * l.size, 0) + t.fees;
    if (debit > 0) return debit;
    // credit trade: capital at risk is the worst payoff over a wide price range
    const lo = t.entryPrice * 0.2;
    let worst = 0;
    for (let k = 0; k <= 200; k++) worst = Math.min(worst, payoffAt(t.legs, lo + ((t.entryPrice * 3 - lo) * k) / 200));
    return -worst;
  });
  const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  return {
    trades,
    totalPnl: cum,
    winRate: trades.length ? wins.length / trades.length : 0,
    avgPnl: avg(pnls),
    avgWin: avg(wins),
    avgLoss: avg(losses),
    maxDrawdown,
    best: pnls.length ? Math.max(...pnls) : 0,
    worst: pnls.length ? Math.min(...pnls) : 0,
    avgCapital: avg(capital),
    equity,
  };
}
