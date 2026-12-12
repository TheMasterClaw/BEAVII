import { NextRequest, NextResponse } from 'next/server';
import { unstable_cache } from 'next/cache';
import { ethers } from 'ethers';
import { BASE_SEPOLIA, CASH_TOKEN, DEPLOYMENT, EXCHANGE_ADDRESS, HAS_EXCHANGE, IS_DEPLOYED, STOCKS, STOCK_VAULT } from '@/config/base-sepolia';
import { fetchAllStockPrices } from '@/lib/stock-prices';
import { getBaseTokenizedStocks } from '@/lib/coinmarketcap';
import { fetchDexMarkets } from '@/lib/dex-price';
import { pickStockPrice } from '@/lib/market-session';
import { b20Iface, exchangeIface, getStockVault, multicall } from '@/lib/stock-vault';
import { ETFS_TAG } from '@/lib/etf-cache';

export const dynamic = 'force-dynamic';

const ZERO = BigInt(0);
type Holding = { token: string; targetWeight: bigint; balance: bigint; valueUsd: bigint };

/**
 * Seconds the wallet-independent part (catalog, live + onchain prices, flagship vault) is cached. It was ~290 KB and
 * 4-8 s uncached, refetched every 30 s by every open Stocks tab. Tagged with ETFS_TAG, so a price sync, rebalance or
 * set-weights (all call invalidateEtfCache) refreshes it at once. Wallet balances are always read live.
 */
const MARKET_TTL = 30;

function baseInfo() {
  return {
    network: { chainId: BASE_SEPOLIA.chainId, name: BASE_SEPOLIA.name, explorer: BASE_SEPOLIA.blockExplorer, faucetUrl: BASE_SEPOLIA.faucetUrl },
    deployed: IS_DEPLOYED,
    hasExchange: HAS_EXCHANGE,
    exchange: EXCHANGE_ADDRESS || null,
    factory: DEPLOYMENT.factory?.address ?? null,
    cashToken: CASH_TOKEN,
    agentWallet: DEPLOYMENT.agentWallet,
    priceSources: {
      nav: 'Coinbase Tokenized Stocks API',
      market: 'Underlying market price x token multiplier',
      onchain: 'Base DEX price of the real token (outside US market hours; it trades 24/7)',
      stats: 'CoinMarketCap (Base mainnet token)',
    },
  };
}

/** Everything that doesn't depend on the caller. JSON-safe (no bigints) so it can live in the data cache. */
async function readMarket() {
  const [live, cmc] = await Promise.all([
    fetchAllStockPrices().catch(() => null),
    getBaseTokenizedStocks().catch((e) => {
      console.warn('CoinMarketCap stats unavailable', (e as Error).message);
      return null;
    }),
  ]);
  const cmcByAddress = new Map((cmc ?? []).map((t) => [t.baseAddress, t]));
  // The real tokens trade 24/7 on Base; outside US market hours that's the live price (see pickStockPrice).
  const dex = STOCKS.length
    ? await fetchDexMarkets(STOCKS.filter((s) => s.mainnetAddress).map((s) => s.mainnetAddress)).catch((e) => {
        console.warn('DEX prices unavailable', (e as Error).message);
        return null;
      })
    : null;
  const now = Date.now();

  // Before the test tokens exist, still serve the full mainnet catalog with live prices.
  const catalog = STOCKS.length
    ? STOCKS
    : (live?.records ?? []).map((r) => ({
        symbol: r.symbol,
        testSymbol: `t${r.symbol}`,
        name: r.name,
        address: '',
        mainnetAddress: r.contract_address,
        decimals: r.decimals,
        isin: r.isin,
        iconUrl: r.icon_url,
        multiplier: Number(r.multiplier) || 1,
        hasNav: Boolean(r.nav_price),
      }));
  const deployedStocks = catalog.filter((s) => s.address);

  // Exchange prices + listing, one multicall for the whole catalog
  let exPrice: (bigint | null)[] = [];
  let exUpdated: (bigint | null)[] = [];
  let exListed: (boolean | null)[] = [];
  if (HAS_EXCHANGE && deployedStocks.length) {
    const calls = deployedStocks.flatMap((s) => [
      { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'price', args: [s.address] },
      { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'priceUpdatedAt', args: [s.address] },
      { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'isListed', args: [s.address] },
    ]);
    const r = await multicall<bigint | boolean>(calls);
    exPrice = deployedStocks.map((_, i) => r[i * 3] as bigint | null);
    exUpdated = deployedStocks.map((_, i) => r[i * 3 + 1] as bigint | null);
    exListed = deployedStocks.map((_, i) => r[i * 3 + 2] as boolean | null);
  }

  // Flagship vault (totals kept as decimal strings so a caller's share value can be computed exactly)
  let vault: { address: string; name: string; symbol: string; totalValueUsd: number; navPerShare: number; totalShares: string; lastRebalance: number } | null = null;
  let vaultTotalValue = '0';
  let vaultSupply = '0';
  const held = new Map<string, Holding>();
  if (IS_DEPLOYED) {
    const v = getStockVault();
    const [holdings, totalValue, nav, supply, name, symbol, lastRebalance] = await Promise.all([
      v.getHoldings() as Promise<Holding[]>,
      v.getTotalValue() as Promise<bigint>,
      v.getNetAssetValue() as Promise<bigint>,
      v.totalSupply() as Promise<bigint>,
      v.name() as Promise<string>,
      v.symbol() as Promise<string>,
      v.lastRebalanceTime() as Promise<bigint>,
    ]);
    for (const h of holdings) held.set(h.token.toLowerCase(), h);
    vaultTotalValue = totalValue.toString();
    vaultSupply = supply.toString();
    vault = {
      address: STOCK_VAULT.address,
      name,
      symbol,
      totalValueUsd: Number(ethers.formatEther(totalValue)),
      navPerShare: Number(ethers.formatEther(nav)),
      totalShares: ethers.formatEther(supply),
      lastRebalance: Number(lastRebalance),
    };
  }

  const deployedIndex = new Map(deployedStocks.map((s, i) => [s.symbol, i]));
  const stocks = catalog.map((s) => {
    const i = deployedIndex.get(s.symbol);
    const lp = pickStockPrice(live?.prices[s.symbol], s.mainnetAddress ? dex?.get(s.mainnetAddress.toLowerCase()) : null, now);
    const p = i !== undefined ? exPrice[i] : null;
    const h = s.address ? held.get(s.address.toLowerCase()) : undefined;
    const m = s.mainnetAddress ? cmcByAddress.get(s.mainnetAddress.toLowerCase()) : undefined;
    return {
      symbol: s.symbol,
      testSymbol: s.testSymbol,
      name: s.name,
      address: s.address,
      mainnetAddress: s.mainnetAddress,
      decimals: s.decimals,
      isin: s.isin,
      iconUrl: s.iconUrl,
      multiplier: s.multiplier,
      livePrice: lp?.price ?? null,
      priceSource: lp?.source ?? null,
      livePriceUpdatedAt: lp?.updatedAt ?? null,
      listed: i !== undefined ? Boolean(exListed[i]) : false,
      onchainPrice: p && p > ZERO ? Number(ethers.formatUnits(p, 8)) : null,
      /** Unix seconds; turned into onchainPriceAgeSec per request so the age stays exact while cached. */
      onchainPriceUpdatedAt: i !== undefined ? Number(exUpdated[i] ?? 0) : 0,
      inBasket: Boolean(h && h.targetWeight > ZERO),
      targetWeightBps: h ? Number(h.targetWeight) : 0,
      vaultBalance: h ? ethers.formatUnits(h.balance, s.decimals) : '0',
      vaultValueUsd: h ? Number(ethers.formatEther(h.valueUsd)) : 0,
      // Base mainnet token stats from CoinMarketCap; null when CMC doesn't track this token
      market: m
        ? {
            cmcId: m.id,
            price: m.price,
            marketCap: m.marketCap,
            volume24h: m.volume24h,
            percentChange24h: m.percentChange24h,
            percentChange7d: m.percentChange7d,
            cmcRank: m.cmcRank,
            updatedAt: m.lastUpdated,
          }
        : null,
    };
  });

  return { tokensCreated: deployedStocks.length, vault, vaultTotalValue, vaultSupply, stocks };
}

const cachedMarket = unstable_cache(readMarket, ['stocks:market:v1'], { revalidate: MARKET_TTL, tags: [ETFS_TAG] });

/** The caller's tUSDC, flagship shares and a balance per deployed stock (in `stocks` order, '0' if not deployed). */
async function readWallet(address: string, stocks: { address: string; decimals: number }[]) {
  const deployed = stocks.map((s, i) => [s, i] as const).filter(([s]) => s.address);
  const calls = [
    ...(CASH_TOKEN.address ? [{ target: CASH_TOKEN.address, iface: b20Iface, fn: 'balanceOf', args: [address] }] : []),
    ...deployed.map(([s]) => ({ target: s.address, iface: b20Iface, fn: 'balanceOf', args: [address] })),
  ];
  const [r, shares] = await Promise.all([
    calls.length ? multicall<bigint>(calls) : Promise.resolve([] as (bigint | null)[]),
    IS_DEPLOYED ? (getStockVault().balanceOf(address) as Promise<bigint>) : Promise.resolve(ZERO),
  ]);
  const cash = CASH_TOKEN.address ? r.shift() ?? ZERO : ZERO;
  const balances = stocks.map(() => '0');
  deployed.forEach(([s, i], j) => {
    if (r[j]) balances[i] = ethers.formatUnits(r[j]!, s.decimals);
  });
  return { cash, shares, balances };
}

/**
 * GET /api/stocks[?address=0x..]
 * Every Coinbase tokenized stock on Base and its Base Sepolia test mirror:
 * - livePrice: Coinbase NAV where published, else the underlying's market price x multiplier
 * - onchainPrice / listed: what the shared StockExchange currently uses
 * - basket fields for the flagship vault, and wallet balances when ?address is given
 */
export async function GET(req: NextRequest) {
  const address = req.nextUrl.searchParams.get('address');
  if (address && !ethers.isAddress(address)) return NextResponse.json({ error: 'invalid address' }, { status: 400 });
  const base = baseInfo();

  try {
    const [market, wallet] = await Promise.all([
      cachedMarket(),
      // Wallet reads need the catalog's addresses but not its prices, so they run alongside the (cached) market read.
      address ? readWallet(address, STOCKS) : Promise.resolve(null),
    ]);
    const now = Math.floor(Date.now() / 1000);

    let user: Record<string, unknown> | null = null;
    if (address && wallet) {
      user = { address, cash: ethers.formatUnits(wallet.cash, CASH_TOKEN.decimals) };
      if (market.vault) {
        const supply = BigInt(market.vaultSupply);
        user.shares = ethers.formatEther(wallet.shares);
        user.sharesValueUsd = supply > ZERO ? Number(ethers.formatEther((wallet.shares * BigInt(market.vaultTotalValue)) / supply)) : 0;
      }
    }

    // STOCKS is the catalog whenever tokens exist; before that nothing is deployed, so every balance is '0'.
    const balanceBySymbol = new Map(wallet ? STOCKS.map((s, i) => [s.symbol, wallet.balances[i]]) : []);
    const stocks = market.stocks.map(({ onchainPriceUpdatedAt: upd, ...s }) => ({
      ...s,
      onchainPriceAgeSec: upd ? now - upd : null,
      userBalance: balanceBySymbol.get(s.symbol) ?? '0',
    }));

    return NextResponse.json({
      ...base,
      tokensCreated: market.tokensCreated,
      vault: market.vault,
      stocks,
      user,
      ...(market.tokensCreated ? {} : { hint: 'Test tokens not created yet: run `node scripts/create-stock-tokens.mjs`.' }),
    });
  } catch (e) {
    console.error('GET /api/stocks failed', e);
    return NextResponse.json({ ...base, error: 'Failed to read Base Sepolia state' }, { status: 502 });
  }
}
