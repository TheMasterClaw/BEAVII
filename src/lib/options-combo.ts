/**
 * Plans atomic multi-leg trades and rolls on the OptionsBook (pure, client-safe): picks the best resting order for
 * every leg, pairs each short with a long of the same type as its spread hedge (so it locks only the strike gap),
 * orders the legs so hedges are bought first, and works out the cash/stock to approve and the expected net cash.
 */
import { optionSeriesId, toStrike8, type Leg } from '@/lib/options-math';

export interface BookOrder {
  orderId: string;
  maker: string;
  isBuy: boolean;
  seriesId: string;
  price: number; // USD per share
  remaining: string; // shares
}

export interface BookFees {
  openFeePerShare: number;
  minFee: number;
  maxFee: number;
}

export interface PlannedLeg {
  leg: Leg;
  seriesId: string;
  order: BookOrder;
  hedgeSeriesId: string | null; // for shorts written as a spread
  opening: boolean;
  fee: number;
  cash: number; // + received, - paid (premium only)
}

export interface ComboPlan {
  legs: PlannedLeg[];
  missing: { leg: Leg; reason: string }[];
  /** Net cash to the trader, fees included (+ credit, - debit). */
  net: number;
  fees: number;
  /** Cash and stock the book will pull: premiums + fees + put collateral / call collateral (stock units, shares). */
  cashNeeded: number;
  stockNeeded: number;
}

export const bookFee = (size: number, cash: number, f: BookFees) => Math.min(Math.max(size * f.openFeePerShare, f.minFee), f.maxFee, cash);

function bestOrder(orders: BookOrder[], seriesId: string, wantAsk: boolean, size: number, account: string) {
  const eligible = orders.filter(
    (o) => o.seriesId === seriesId && o.isBuy !== wantAsk && Number(o.remaining) + 1e-12 >= size && o.maker.toLowerCase() !== account.toLowerCase(),
  );
  eligible.sort((a, b) => (wantAsk ? a.price - b.price : b.price - a.price));
  return eligible[0];
}

/** Extra collateral (beyond the hedge) for a short written against a long, per OptionsBook._spreadExtra. */
export function spreadExtra(short: Leg, hedge: Leg) {
  if (short.isCall) return hedge.strike <= short.strike ? 0 : (short.size * (hedge.strike - short.strike)) / short.strike; // shares
  return hedge.strike >= short.strike ? 0 : short.size * (short.strike - hedge.strike); // cash
}

/**
 * @param legs strategy legs (all on one stock and expiry)
 * @param shortsHeld series ids the trader is already short (buying those is closing, so no fee)
 */
export function planCombo(
  legs: Leg[],
  underlying: string,
  expiry: number,
  orders: BookOrder[],
  fees: BookFees,
  account: string,
  shortsHeld: Set<string> = new Set(),
): ComboPlan {
  const sid = (l: Leg) => optionSeriesId(underlying, toStrike8(l.strike), expiry, l.isCall).toString();
  const longs = legs.filter((l) => l.side === 'long');
  const shorts = legs.filter((l) => l.side === 'short');
  const usedHedges = new Set<Leg>();
  const plan: ComboPlan = { legs: [], missing: [], net: 0, fees: 0, cashNeeded: 0, stockNeeded: 0 };

  for (const leg of [...longs, ...shorts]) {
    const seriesId = sid(leg);
    const order = bestOrder(orders, seriesId, leg.side === 'long', leg.size, account);
    if (!order) {
      plan.missing.push({ leg, reason: leg.side === 'long' ? 'no ask large enough' : 'no bid large enough' });
      continue;
    }
    let hedge: Leg | undefined;
    if (leg.side === 'short') {
      // Prefer the hedge needing the least extra collateral among unused same-type longs of the same size.
      hedge = longs
        .filter((l) => l.isCall === leg.isCall && !usedHedges.has(l) && Math.abs(l.size - leg.size) < 1e-12)
        .sort((a, b) => spreadExtra(leg, a) - spreadExtra(leg, b))[0];
      if (hedge) usedHedges.add(hedge);
    }
    const premium = leg.size * order.price;
    const opening = leg.side === 'short' || !shortsHeld.has(seriesId);
    const fee = opening ? bookFee(leg.size, premium, fees) : 0;
    const cash = leg.side === 'long' ? -premium : premium;
    plan.legs.push({ leg, seriesId, order, hedgeSeriesId: hedge ? sid(hedge) : null, opening, fee, cash });
    plan.net += cash - fee;
    plan.fees += fee;
    if (leg.side === 'long') plan.cashNeeded += premium + fee;
    else {
      const collateral = hedge ? spreadExtra(leg, hedge) : leg.isCall ? leg.size : leg.size * leg.strike;
      if (leg.isCall) plan.stockNeeded += collateral;
      else plan.cashNeeded += collateral;
    }
  }
  return plan;
}

/** Roll a book position to another series (usually the same strike, a later expiry) as one two-leg order. */
export function planRoll(
  position: { seriesId: string; long: number; short: number },
  target: { seriesId: string; isCall: boolean; strike: number },
  orders: BookOrder[],
  fees: BookFees,
  account: string,
) {
  const isShort = position.short > 0 && position.long === 0;
  const size = isShort ? position.short : position.long;
  // close the current leg, then open the new one
  const close = bestOrder(orders, position.seriesId, isShort, size, account); // short closes by buying an ask
  const open = bestOrder(orders, target.seriesId, !isShort, size, account); // long re-opens by buying an ask
  if (!close || !open) return { ok: false as const, reason: !close ? 'no order to close against' : 'no order in the new series' };
  const closeCash = isShort ? -size * close.price : size * close.price;
  const openCash = isShort ? size * open.price : -size * open.price;
  const openFee = bookFee(size, size * open.price, fees);
  return {
    ok: true as const,
    size,
    isShort,
    legs: [
      { orderId: close.orderId, writeFirst: false },
      { orderId: open.orderId, writeFirst: isShort },
    ],
    net: closeCash + openCash - openFee,
    cashNeeded: (isShort ? size * close.price : 0) + (isShort ? 0 : size * open.price) + openFee + (isShort && !target.isCall ? size * target.strike : 0),
    stockNeeded: isShort && target.isCall ? size : 0,
  };
}
