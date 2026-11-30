import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { CASH_TOKEN, DEPLOYMENT, EXCHANGE_ADDRESS, HAS_EXCHANGE, HAS_OPTIONS, OPTIONS_ADDRESS, findStock } from '@/config/base-sepolia';
import { exchangeIface, getB20, multicall } from '@/lib/stock-vault';
import { OPTIONS_ABI, getStockOptions } from '@/lib/options-agent';
import { DEFAULT_OPTION_FEES, DEFAULT_OPTION_PARAMS, DEFAULT_VOLS } from '@/lib/options-math';

export const dynamic = 'force-dynamic';

const optionsIface = new ethers.Interface(OPTIONS_ABI);
const wad = (v: bigint) => Number(ethers.formatEther(v));

/** Optionable stocks: the deployment's list, else the NAV-priced stocks with a default vol. */
function underlyingStocks() {
  const listed = DEPLOYMENT.options?.underlyings;
  const symbols = listed?.length ? listed : Object.keys(DEFAULT_VOLS);
  return symbols.map((s) => findStock(s)).filter((s): s is NonNullable<typeof s> => Boolean(s?.address));
}

interface SeriesTuple {
  underlying: string;
  expiry: bigint;
  isCall: boolean;
  settled: boolean;
  strike: bigint;
  settlementPrice: bigint;
  payoutPerUnit: bigint;
  openInterest: bigint;
}

function seriesJson(id: bigint, s: SeriesTuple) {
  const stock = findStock(s.underlying);
  return {
    id: id.toString(),
    underlying: s.underlying,
    symbol: stock?.symbol ?? null,
    testSymbol: stock?.testSymbol ?? null,
    expiry: Number(s.expiry),
    isCall: s.isCall,
    strike: Number(s.strike) / 1e8,
    settled: s.settled,
    settlementPrice: s.settled ? Number(s.settlementPrice) / 1e8 : null,
    payoutPerShare: s.settled ? wad(s.payoutPerUnit) : null,
    openInterest: ethers.formatEther(s.openInterest),
  };
}

/**
 * GET /api/options[?address=0x..]
 * Fractional calls/puts pool: parameters, fee schedule, platform revenue, pool state, optionable stocks (spot + vol),
 * open series, and with ?address the wallet's positions (with cost basis), realised P&L, LP position, tUSDC balance. Before deployment it still returns the
 * stocks with exchange prices and default vols, so the UI can show an indicative chain.
 */
export async function GET(req: NextRequest) {
  const address = req.nextUrl.searchParams.get('address');
  if (address && !ethers.isAddress(address)) return NextResponse.json({ error: 'invalid address' }, { status: 400 });
  const stocks = underlyingStocks();

  try {
    const priceCalls = HAS_EXCHANGE
      ? stocks.flatMap((s) => [
          { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'price', args: [s.address] },
          { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'priceUpdatedAt', args: [s.address] },
        ])
      : [];
    const volCalls = HAS_OPTIONS ? stocks.map((s) => ({ target: OPTIONS_ADDRESS, iface: optionsIface, fn: 'volatility', args: [s.address] })) : [];
    const res = await multicall<bigint>([...priceCalls, ...volCalls]);
    const now = Math.floor(Date.now() / 1000);
    const underlyings = stocks.map((s, i) => {
      const px = HAS_EXCHANGE ? res[i * 2] : null;
      const at = HAS_EXCHANGE ? res[i * 2 + 1] : null;
      const vol = HAS_OPTIONS ? res[priceCalls.length + i] : null;
      return {
        symbol: s.symbol,
        testSymbol: s.testSymbol,
        name: s.name,
        address: s.address,
        iconUrl: s.iconUrl ?? null,
        decimals: s.decimals,
        spot: px ? Number(px) / 1e8 : (s.priceUsd ?? s.navPrice ?? null),
        spotAgeSec: at ? now - Number(at) : null,
        vol: vol != null ? wad(vol) : (DEFAULT_VOLS[s.symbol] ?? null),
      };
    });

    const base = {
      deployed: HAS_OPTIONS,
      address: OPTIONS_ADDRESS || null,
      cashToken: CASH_TOKEN,
      underlyings,
      hint: HAS_OPTIONS ? undefined : 'Run `node scripts/deploy-options.mjs` to deploy the options pool. Prices below are indicative.',
    };
    if (!HAS_OPTIONS) return NextResponse.json({ ...base, params: { ...DEFAULT_OPTION_PARAMS, maxPriceAge: 4 * 86400, maxUtilizationBps: 8000 }, fees: DEFAULT_OPTION_FEES, platform: null, pool: null, series: [], user: null });

    const options = getStockOptions();
    const [pool, spreadBps, minPremiumBps, maxUtilizationBps, riskFreeRate, maxPriceAge, tradingCutoff, maxExpiry, moneynessBandBps, paused, count] =
      await Promise.all([
        options.poolState(),
        options.spreadBps(),
        options.minPremiumBps(),
        options.maxUtilizationBps(),
        options.riskFreeRate(),
        options.maxPriceAge(),
        options.tradingCutoff(),
        options.maxExpiry(),
        options.moneynessBandBps(),
        options.paused(),
        options.seriesCount(),
      ]);
    const [takerFeeBps, exerciseFeeBps, feeCapBps, minTradeFee, protocolFeesUsd, treasury] = await Promise.all([
      options.takerFeeBps(),
      options.exerciseFeeBps(),
      options.feeCapBps(),
      options.minTradeFee(),
      options.protocolFeesUsd(),
      options.treasury(),
    ]);
    const all: { id: bigint; series: SeriesTuple }[] = [];
    for (let off = 0n; off < count; off += 200n) all.push(...(await options.getSeriesRange(off, 200n)));

    let user = null;
    if (address) {
      const cash = getB20(CASH_TOKEN.address);
      const ids = all.map((s) => s.id);
      const [bal, allowance, shares, lpValue, balances, realized, lpBasis, lpRealized, trades] = await Promise.all([
        cash.balanceOf(address) as Promise<bigint>,
        cash.allowance(address, OPTIONS_ADDRESS) as Promise<bigint>,
        options.lpShares(address) as Promise<bigint>,
        options.lpValue(address) as Promise<bigint>,
        ids.length ? (options.balanceOfBatch(ids.map(() => address), ids) as Promise<bigint[]>) : Promise.resolve([] as bigint[]),
        options.realizedPnl(address) as Promise<bigint>,
        options.lpCostBasis(address) as Promise<bigint>,
        options.lpRealizedPnl(address) as Promise<bigint>,
        options.totalTrades(address) as Promise<bigint>,
      ]);
      const held = all.map((s, i) => ({ s, size: balances[i] ?? 0n })).filter((h) => h.size > 0n);
      const basis = await multicall<bigint>(
        held.map((h) => ({ target: OPTIONS_ADDRESS, iface: optionsIface, fn: 'costBasis', args: [address, h.s.id] })),
      );
      user = {
        address,
        cash: ethers.formatUnits(bal, CASH_TOKEN.decimals),
        allowance: allowance.toString(),
        lpShares: ethers.formatEther(shares),
        lpValueUsd: wad(lpValue),
        lpCostBasisUsd: wad(lpBasis),
        lpRealizedPnlUsd: wad(lpRealized),
        realizedPnlUsd: wad(realized),
        totalTrades: Number(trades),
        positions: held.map((h, i) => ({ ...seriesJson(h.s.id, h.s.series), size: ethers.formatEther(h.size), costBasisUsd: wad(basis[i] ?? 0n) })),
      };
    }

    return NextResponse.json({
      ...base,
      paused,
      params: {
        spreadBps: Number(spreadBps),
        minPremiumBps: Number(minPremiumBps),
        maxUtilizationBps: Number(maxUtilizationBps),
        riskFreeRate: wad(riskFreeRate),
        maxPriceAge: Number(maxPriceAge),
        tradingCutoff: Number(tradingCutoff),
        maxExpiry: Number(maxExpiry),
        moneynessBandBps: Number(moneynessBandBps),
      },
      fees: {
        takerFeeBps: Number(takerFeeBps),
        exerciseFeeBps: Number(exerciseFeeBps),
        feeCapBps: Number(feeCapBps),
        minTradeFee: wad(minTradeFee),
      },
      platform: { treasury, feesCollectedUsd: wad(protocolFeesUsd) },
      pool: {
        cashUsd: wad(pool.cash),
        lockedUsd: wad(pool.locked),
        owedUsd: wad(pool.owed),
        liabilityUsd: wad(pool.liability),
        poolValueUsd: wad(pool.poolValue),
        freeUsd: wad(pool.free),
        totalShares: ethers.formatEther(pool.totalShares),
        sharePrice: pool.totalShares > 0n ? wad(pool.poolValue) / wad(pool.totalShares) : 1,
        activeSeries: Number(pool.activeSeries),
      },
      series: all.filter((s) => !s.series.settled).map((s) => seriesJson(s.id, s.series)),
      user,
    });
  } catch (e) {
    console.error('GET /api/options failed', e);
    return NextResponse.json({ error: 'Failed to read options pool state' }, { status: 502 });
  }
}
