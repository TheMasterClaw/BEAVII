/**
 * US equities regular session (NYSE/Nasdaq, 09:30–16:00 America/New_York, Mon–Fri). Holidays aren't listed: on a
 * holiday the underlying quote simply stops updating, which callers catch by also checking the quote's age.
 * Outside this window the real tokenized stocks keep trading 24/7 on Base, so that's the live price then.
 */
const etParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });

export function isUsRegularSession(now = Date.now()): boolean {
  const p = Object.fromEntries(etParts.formatToParts(now).map((x) => [x.type, x.value]));
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const min = Number(p.hour) * 60 + Number(p.minute);
  return min >= 9 * 60 + 30 && min < 16 * 60;
}

/**
 * Only Base pools at least this deep stand in for a stock's price: these become mint/redeem prices, and a deep pool
 * is expensive to push. Downstream, the CoinMarketCap cross-check, MAX_PRICE_MOVE and the PriceGuard band still apply.
 */
export const MIN_STOCK_DEX_LIQUIDITY_USD = 100_000;
/** An underlying `market` quote older than this means its exchange isn't printing (closed, holiday, halted). */
export const MAX_SESSION_QUOTE_AGE_MS = 20 * 60_000;

type Primary = { price: number; source: 'nav' | 'market'; updatedAt: string | null };
type Dex = { priceUsd: number; liquidityUsd: number };

/**
 * The live price of a tokenized stock. In the US regular session: Coinbase NAV, else the underlying's quote x
 * multiplier, as before. Outside it (or once the underlying quote goes quiet, e.g. on a holiday) the real token keeps
 * trading on Base, so its liquidity-weighted median DEX price (`onchain`) is the live price, when its pools are deep
 * enough. Null when neither is usable.
 */
export function pickStockPrice(primary: Primary | undefined | null, dex: Dex | undefined | null, now = Date.now()) {
  const primaryOk = primary && Number.isFinite(primary.price) && primary.price > 0 ? primary : null;
  const primaryLive =
    primaryOk &&
    isUsRegularSession(now) &&
    (primaryOk.source === 'nav' || (primaryOk.updatedAt != null && now - Date.parse(primaryOk.updatedAt) < MAX_SESSION_QUOTE_AGE_MS));
  if (!primaryLive && dex && dex.liquidityUsd >= MIN_STOCK_DEX_LIQUIDITY_USD && Number.isFinite(dex.priceUsd) && dex.priceUsd > 0) {
    return { price: dex.priceUsd, source: 'onchain' as const, updatedAt: new Date(now).toISOString() };
  }
  return primaryOk ? { price: primaryOk.price, source: primaryOk.source, updatedAt: primaryOk.updatedAt } : null;
}
