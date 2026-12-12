/**
 * ITF constants, types and pure helpers with no ethers dependency, so client components can import them
 * without pulling ethers into the browser bundle. Re-exported from '@/lib/etf' for server code.
 */
import { DEPLOYMENT } from '@/config/base-sepolia';

const dep = DEPLOYMENT as typeof DEPLOYMENT & {
  factory?: { address: string; implementation?: string; protocolFeeBps?: number };
  exchange?: { address: string };
  legacy?: { factory?: { address?: string } }[];
};
export const ETF_FACTORY_ADDRESS = dep.factory?.address ?? '';
/** Retired factories (scripts/migrate-factory.mjs). Their ITFs stay live on the exchange, so keep listing them. */
export const LEGACY_FACTORY_ADDRESSES = (dep.legacy ?? [])
  .map((l) => l.factory?.address ?? '')
  .filter((a) => a && a.toLowerCase() !== ETF_FACTORY_ADDRESS.toLowerCase());
/**
 * True for an ITF cloned by a retired factory (pass the vault's factory()). Those vaults run older code without
 * depositWithMin, so buys use deposit() after checking a simulated fill against the same minimum.
 */
export const isLegacyFactory = (factory: string) => LEGACY_FACTORY_ADDRESSES.some((a) => a.toLowerCase() === factory.toLowerCase());
export const STOCK_EXCHANGE_ADDRESS =dep.exchange?.address ?? '';
export const FACTORY_DEPLOYED = Boolean(ETF_FACTORY_ADDRESS);

/** Limits enforced by the contracts (StockBasketVault / ETFFactory constants). */
export const FEE_LIMITS = { managementBps: 500, entryBps: 100, exitBps: 100, timelockDays: 3, maxAssets: 20 } as const;

/**
 * False when an ITF's only shares are the 1e-9 "dead shares" locked on its first deposit (no one has invested, or
 * everyone has redeemed). NAV per share is then leftover dust divided by a tiny supply (e.g. $29M/share on $0.03),
 * so the UI shows "—" instead. Same threshold as the NAV history recorder.
 */
export const MIN_INVESTED_SHARES = 1e-6;
export const hasInvestors = (totalShares: number) => totalShares >= MIN_INVESTED_SHARES;

/**
 * ITFs launched by our own test runs (tests/e2e "E2E test <date>", the audit's "Audit Test"). The factory is
 * permissionless and can't delete them, so the public lists hide them. The API still returns them: the e2e suite
 * reads its own fund back from /api/etfs, and a manager still sees theirs under "Managed by you".
 */
export const isTestFund = (e: { name: string; description?: string }) =>
  /^(E2E test|Audit Test)\b/i.test(e.name.trim()) || /\bNot for use\.?$/i.test((e.description ?? '').trim());

export interface EtfFees {
  managementFeeBps: number;
  entryFeeBps: number;
  exitFeeBps: number;
}

export interface EtfHolding {
  token: string;
  symbol: string;
  name: string;
  iconUrl?: string;
  targetWeightBps: number;
  actualWeightBps: number;
  balance: string;
  priceUsd: number | null;
  priceAgeSec: number | null;
  valueUsd: number;
}

export interface EtfSummary {
  address: string;
  name: string;
  symbol: string;
  description: string;
  manager: string;
  feeRecipient: string;
  fees: EtfFees;
  protocolFeeBps: number;
  totalValueUsd: number;
  navPerShare: number;
  totalShares: number;
  managerFeesUsd: number;
  protocolFeesUsd: number;
  createdAt: number;
  assetCount: number;
  /** Manager-uploaded cover image, added by the /api/etfs routes; absent means use the default art. */
  coverUrl?: string | null;
}

export interface EtfDetail extends EtfSummary {
  paused: boolean;
  lastRebalance: number;
  pendingFees: EtfFees | null;
  pendingFeesEta: number;
  accruedFeeShares: number;
  holdings: EtfHolding[];
  /** null for ITFs on an older vault implementation, which have no dividend support. */
  dividends: EtfDividends | null;
  account: null | {
    address: string;
    shares: number;
    /** Exact share balance in wei, for "Max" redeems (the float in `shares` can round above the balance). */
    sharesWei: string;
    valueUsd: number;
    cash: number;
    isManager: boolean;
    /** Value of fee shares currently held by this account if it is the fee recipient. */
    feeRecipientValueUsd: number;
  };
}

export type DividendPolicy = 'accumulate' | 'distribute';

export interface EtfDividends {
  policy: DividendPolicy;
  /** Uninvested cash counted in NAV (income kept under Accumulate, reinvested dividends), USD. */
  reserveUsd: number;
  /** Distributed but not yet claimed or reinvested, USD. */
  unclaimedUsd: number;
  totalDistributedUsd: number;
  /** Unix seconds of the last manager payout from fund assets (0 = never). */
  lastPayout: number;
  /** Earliest unix second the next payout from fund assets is allowed. */
  nextPayoutAt: number;
  maxPayoutBps: number;
  /** Underlying-dividend oracle the ITF reads (empty = none set yet). */
  oracle: string;
  account: null | {
    /** Claimable now, USD (tUSDC). */
    owedUsd: number;
    owedWei: string;
    claimedUsd: number;
    autoReinvest: boolean;
  };
}

/** What a manager earns per year at a given AUM (management fee only, after the protocol cut). */
export function estimateManagerYearlyUsd(aumUsd: number, fees: EtfFees, protocolFeeBps: number) {
  return aumUsd * (fees.managementFeeBps / 10_000) * (1 - protocolFeeBps / 10_000);
}

export const bpsToPct = (bps: number, digits = 2) => `${(bps / 100).toFixed(digits)}%`;

// ---------------------------------------------------------------- slippage quotes (pure bigint math)

/**
 * Default tolerance for buys and cash redemptions. A price sync landing between the quote and the transaction moves
 * NAV; past this the transaction reverts instead of filling at a price the user never saw.
 */
export const DEFAULT_SLIPPAGE_BPS = 100; // 1%
const BPS = BigInt(10_000);
const E18 = BigInt(10) ** BigInt(18);

/** minSharesOut for depositWithMin(cash): shares at `nav` (18 dp), less the entry fee and the tolerance. */
export function minSharesOut(nav: bigint, entryBps: bigint, cashAmount: bigint, cashDecimals: number, slippageBps = DEFAULT_SLIPPAGE_BPS) {
  if (nav === BigInt(0)) return BigInt(0);
  const usd = cashAmount * BigInt(10) ** BigInt(18 - cashDecimals);
  const net = (((usd * E18) / nav) * (BPS - entryBps)) / BPS;
  return (net * (BPS - BigInt(slippageBps))) / BPS;
}

/** minAmountOut for withdraw(shares, cash): cash at `nav` (18 dp), less the exit fee and the tolerance. */
export function minCashOut(nav: bigint, exitBps: bigint, shares: bigint, cashDecimals: number, slippageBps = DEFAULT_SLIPPAGE_BPS) {
  const usd = (((shares * (BPS - exitBps)) / BPS) * nav) / E18;
  const cash = usd / BigInt(10) ** BigInt(18 - cashDecimals);
  return (cash * (BPS - BigInt(slippageBps))) / BPS;
}
