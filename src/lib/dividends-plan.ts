/** Pure planning for the dividend agent (src/lib/dividend-agent.ts): which underlying dividends to post. */
import { underlyingTicker } from '@/lib/stock-prices-core.mjs';

const DAY = 86_400;
/** Must match DividendOracle.MIN_GAP / MAX_BACKDATE. */
export const MIN_GAP_SEC = 20 * DAY;
export const MAX_BACKDATE_SEC = 30 * DAY;
export interface UnderlyingDividend {
  /** Ex-dividend date, unix seconds. */
  exDate: number;
  /** Cash per underlying share, USD. */
  amount: number;
}

export interface DividendPost {
  token: string;
  symbol: string;
  exDate: number;
  /** USD per whole token = per-share amount x multiplier. */
  amountPerToken: number;
}

/**
 * Pure: which dividends to post. For each held token, the newest dividend that the oracle would accept (in the past,
 * within MAX_BACKDATE, at least MIN_GAP after the last posted ex-date, and not above maxYield of the price).
 */
export function planDividendPosts(
  tokens: { token: string; symbol: string; multiplier: number; priceUsd: number; lastExDate: number }[],
  dividends: Record<string, UnderlyingDividend[]>,
  nowSec: number,
  maxYield = 0.05,
): DividendPost[] {
  const out: DividendPost[] = [];
  for (const t of tokens) {
    const list = (dividends[underlyingTicker(t.symbol)] ?? [])
      .filter((d) => d.amount > 0 && d.exDate <= nowSec && d.exDate + MAX_BACKDATE_SEC >= nowSec)
      .filter((d) => !t.lastExDate || d.exDate >= t.lastExDate + MIN_GAP_SEC)
      .sort((a, b) => b.exDate - a.exDate);
    const d = list[0];
    if (!d) continue;
    const amountPerToken = d.amount * (t.multiplier || 1);
    if (!(t.priceUsd > 0) || amountPerToken > t.priceUsd * maxYield) continue;
    out.push({ token: t.token, symbol: t.symbol, exDate: d.exDate, amountPerToken });
  }
  return out;
}
