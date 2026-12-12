/**
 * Second-source check for stock prices that come from the underlying's market price (Yahoo spark, unofficial).
 *
 * Coinbase NAV is the issuer's official per-token value, so `nav` rows are trusted as is. A `market` row (or an
 * `onchain` row: the real token's Base DEX price, used outside US market hours) is compared
 * with CoinMarketCap's quote for the real Coinbase token on Base mainnet (same unit: USD per whole token). If they
 * disagree by more than MAX_SOURCE_DIVERGENCE the update is held back, like an oversized move: a wrong ticker mapping,
 * a missed split or a bad tick would otherwise become every ITF's mint/redeem price.
 *
 * No reference (CMC down, no key, token not tracked, quote stale) never blocks an update: the row goes through and is
 * counted as unverified, and the PriceGuard band and MAX_PRICE_MOVE still apply.
 */

/**
 * 15%. Meant to catch gross errors (wrong ticker, missed split, currency mix-up: 30%+ off), not normal drift. Measured
 * 2026-11-30 on 34 stocks with a CMC quote: median gap 1.8%, max 9.1%, so 10% would have held back real prices from
 * thin tokens. MAX_PRICE_MOVE and the PriceGuard band cover smaller errors.
 */
export const MAX_SOURCE_DIVERGENCE = 0.15;
/** A reference quote older than this is ignored (CMC stops updating tokens that stop trading). */
export const MAX_REFERENCE_AGE_MS = 48 * 3600_000;

export interface CheckedRow {
  symbol: string;
  price: number;
  source: string;
}

export interface Reference {
  price: number;
  updatedAt?: string | null;
}

export interface Diverged {
  symbol: string;
  price: number;
  reference: number;
}

export function crossCheckPrices<T extends CheckedRow>(rows: T[], reference: Map<string, Reference>, now = Date.now()) {
  const accepted: T[] = [];
  const diverged: Diverged[] = [];
  let verified = 0;
  let unverified = 0;
  for (const r of rows) {
    if (r.source !== 'market' && r.source !== 'onchain') {
      accepted.push(r);
      continue;
    }
    const ref = reference.get(r.symbol);
    const age = ref?.updatedAt ? now - Date.parse(ref.updatedAt) : 0;
    if (!ref || !(ref.price > 0) || !Number.isFinite(age) || age > MAX_REFERENCE_AGE_MS) {
      unverified++;
      accepted.push(r);
      continue;
    }
    if (Math.abs(r.price / ref.price - 1) > MAX_SOURCE_DIVERGENCE) {
      diverged.push({ symbol: r.symbol, price: r.price, reference: ref.price });
      continue;
    }
    verified++;
    accepted.push(r);
  }
  return { accepted, diverged, verified, unverified };
}
