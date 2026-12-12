/**
 * Base Sepolia (chain 84532) configuration and the tokenized-stock deployment.
 *
 * Addresses come from src/config/deployments/base-sepolia.json, written by
 * `node scripts/deploy-base-sepolia.mjs`. Each test stock is a B-20 Asset token that mirrors a
 * Coinbase tokenized stock on Base mainnet (same name, decimals and ISIN, priced at its live NAV).
 */
import deployment from './deployments/base-sepolia.json';

export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BASE_SEPOLIA_CHAIN_ID_HEX = '0x14a34';

export const BASE_SEPOLIA = {
  chainId: BASE_SEPOLIA_CHAIN_ID,
  name: 'Base Sepolia',
  rpcUrl: process.env.NEXT_PUBLIC_BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org',
  blockExplorer: 'https://sepolia.basescan.org',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  faucetUrl: 'https://portal.cdp.coinbase.com/onchain-tools/faucet',
} as const;

/** Params for wallet_addEthereumChain */
export const BASE_SEPOLIA_WALLET_PARAMS = {
  chainId: BASE_SEPOLIA_CHAIN_ID_HEX,
  chainName: BASE_SEPOLIA.name,
  nativeCurrency: BASE_SEPOLIA.nativeCurrency,
  rpcUrls: ['https://sepolia.base.org'],
  blockExplorerUrls: [BASE_SEPOLIA.blockExplorer],
};

export interface TestStock {
  /** 'crypto' for the CoinMarketCap top-N test tokens (scripts/create-crypto-tokens.mjs); stocks omit it. */
  kind?: 'stock' | 'crypto';
  symbol: string; // mainnet Coinbase symbol, e.g. TSLAc (crypto: CMC symbol, e.g. BTC)
  testSymbol: string; // tTSLAc
  name: string;
  address: string; // Base Sepolia B-20 address
  mainnetAddress: string; // the real token on Base mainnet (Coinbase stock token, or the coin's Base contract)
  decimals: number;
  isin?: string;
  iconUrl?: string;
  multiplier?: number;
  navPrice?: number | null; // Coinbase NAV at creation time (null for the ~400 stocks without a published NAV)
  navPriceUpdatedAt?: string | null;
  hasNav?: boolean;
  priceUsd?: number; // price at creation time, USD per token
  priceSource?: 'nav' | 'market' | 'cmc' | 'dex';
  priceUpdatedAt?: string | null;
  cmcId?: number; // crypto only
  cmcRank?: number | null; // crypto only, rank when the token was created
  imported?: boolean; // a user-imported Base launchpad token (src/lib/imported-assets/store.ts)
}

interface Deployment {
  chainId: number;
  explorer: string;
  deployer: string;
  agentWallet: string;
  b20Factory: string;
  stocks: TestStock[];
  /** Top-N Base assets by market cap (CoinMarketCap: coins with a Base contract, plus ETH), as B-20 test tokens. */
  cryptos?: TestStock[];
  cashToken?: { symbol: string; name: string; decimals: number; address: string };
  vault?: { address: string; name: string; symbol: string };
  exchange?: { address: string };
  factory?: { address: string; implementation?: string };
  /** Bounded front door to exchange.setPrices (scripts/deploy-guards.mjs). When set, the agent key prices through it. */
  priceGuard?: { address: string };
  /** Capped faucet that holds MINT_ROLE instead of the agent key (scripts/deploy-guards.mjs). */
  faucet?: { address: string };
  /** Owns the exchange; the agent key may list user-imported tokens through it (scripts/deploy-lister.mjs). */
  assetLister?: { address: string };
  /** Fractional calls/puts pool (scripts/deploy-options.mjs). Prices against the StockExchange feed. */
  options?: { address: string; treasury?: string; underlyings?: string[]; deployBlock?: number };
  /** Peer-to-peer options order book (scripts/deploy-options.mjs): users write and trade with each other. */
  optionsBook?: { address: string; treasury?: string; deployBlock?: number };
  /** Buy / sell desk: users trade the test tokens for tUSDC at the exchange price (scripts/deploy-desk.mjs). */
  desk?: { address: string; treasury?: string; feeBps?: number; deployBlock?: number };
  /** Mirrors underlying-stock dividends for ITFs on the Distribute policy (scripts/deploy-dividends.mjs). */
  dividendOracle?: { address: string; deployBlock?: number };
  basket?: { symbol: string; address: string; weight: number }[];
  deployedAt?: string;
}

export const DEPLOYMENT = deployment as Deployment;
export const IS_DEPLOYED = Boolean(DEPLOYMENT.vault?.address && DEPLOYMENT.cashToken?.address);
/** Stock tokens exist and the shared StockExchange (price feed + issuer) is deployed. */
export const HAS_EXCHANGE = Boolean(DEPLOYMENT.exchange?.address && DEPLOYMENT.cashToken?.address);
export const EXCHANGE_ADDRESS = DEPLOYMENT.exchange?.address ?? '';
export const FACTORY_ADDRESS = DEPLOYMENT.factory?.address ?? '';
export const PRICE_GUARD_ADDRESS = DEPLOYMENT.priceGuard?.address ?? '';
export const FAUCET_ADDRESS = DEPLOYMENT.faucet?.address ?? '';
export const ASSET_LISTER_ADDRESS = DEPLOYMENT.assetLister?.address ?? '';
export const OPTIONS_ADDRESS = DEPLOYMENT.options?.address ?? '';
export const HAS_OPTIONS = Boolean(OPTIONS_ADDRESS && HAS_EXCHANGE);
export const OPTIONS_BOOK_ADDRESS = DEPLOYMENT.optionsBook?.address ?? '';
export const HAS_OPTIONS_BOOK = Boolean(OPTIONS_BOOK_ADDRESS && HAS_EXCHANGE);
export const DESK_ADDRESS = DEPLOYMENT.desk?.address ?? '';
export const DIVIDEND_ORACLE_ADDRESS = DEPLOYMENT.dividendOracle?.address ?? '';
export const HAS_DESK = Boolean(DESK_ADDRESS && HAS_EXCHANGE);
export const STOCKS: TestStock[] = DEPLOYMENT.stocks;
export const CRYPTOS: TestStock[] = (DEPLOYMENT.cryptos ?? []).map((c) => ({ ...c, kind: 'crypto' as const }));
/** Everything an ITF can hold: tokenized stocks, then crypto. */
export const ASSETS: TestStock[] = [...STOCKS, ...CRYPTOS];
export const CASH_TOKEN = DEPLOYMENT.cashToken ?? { symbol: 'tUSDC', name: 'Test USD Coin', decimals: 6, address: '' };
export const STOCK_VAULT = DEPLOYMENT.vault ?? { address: '', name: 'BEAVII Magnificent 7', symbol: 'bMAG7' };

/** Looks up a stock or crypto test token by address, symbol or test symbol. Stocks win symbol clashes. */
export function findStock(addressOrSymbol: string): TestStock | undefined {
  const k = addressOrSymbol.toLowerCase();
  return ASSETS.find(
    (s) => s.address.toLowerCase() === k || s.symbol.toLowerCase() === k || s.testSymbol.toLowerCase() === k,
  );
}

export function explorerUrl(value: string, type: 'address' | 'tx' | 'token' = 'address') {
  return `${BASE_SEPOLIA.blockExplorer}/${type}/${value}`;
}
