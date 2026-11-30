import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { CASH_TOKEN, HAS_OPTIONS_BOOK, OPTIONS_BOOK_ADDRESS, findStock } from '@/config/base-sepolia';
import BookJSON from '@/lib/abis/OptionsBook.json';
import { b20Iface, getBaseSepoliaProvider, multicall } from '@/lib/stock-vault';

export const dynamic = 'force-dynamic';

const bookIface = new ethers.Interface(BookJSON.abi);
const cash = (v: bigint) => Number(ethers.formatUnits(v, CASH_TOKEN.decimals));

interface SeriesTuple {
  underlying: string;
  expiry: bigint;
  isCall: boolean;
  settled: boolean;
  strike: bigint;
  settlementPrice: bigint;
  openInterest: bigint;
}

/**
 * GET /api/options/book[?address=0x..]
 * Peer-to-peer options order book: fee schedule, every series, every open order, and with ?address the wallet's
 * longs, shorts (with locked collateral), net cash flow per series, and stock/cash balances for writing.
 */
export async function GET(req: NextRequest) {
  const address = req.nextUrl.searchParams.get('address');
  if (address && !ethers.isAddress(address)) return NextResponse.json({ error: 'invalid address' }, { status: 400 });
  if (!HAS_OPTIONS_BOOK) {
    return NextResponse.json({
      deployed: false,
      address: null,
      fees: { openFeePerShare: 0.01, minFee: 0.02, maxFee: 10 },
      series: [],
      orders: [],
      user: null,
      hint: 'Run `node scripts/deploy-options.mjs` to deploy the order book.',
    });
  }

  try {
    const book = new ethers.Contract(OPTIONS_BOOK_ADDRESS, BookJSON.abi, getBaseSepoliaProvider());
    const [count, nextOrderId, openFeePerShare, minFee, maxFee, feesCollected] = await Promise.all([
      book.seriesCount() as Promise<bigint>,
      book.nextOrderId() as Promise<bigint>,
      book.openFeePerShare() as Promise<bigint>,
      book.minFee() as Promise<bigint>,
      book.maxFee() as Promise<bigint>,
      book.feesCollected() as Promise<bigint>,
    ]);
    // seriesAt returns (id, series); multicall decodes only the first output, so read ids, then the structs by id.
    const ids = (
      await multicall<bigint>(
        Array.from({ length: Number(count) }, (_, i) => ({ target: OPTIONS_BOOK_ADDRESS, iface: bookIface, fn: 'seriesAt', args: [i] })),
      )
    ).filter((v): v is bigint => v != null);
    const structs = await multicall<SeriesTuple>(ids.map((id) => ({ target: OPTIONS_BOOK_ADDRESS, iface: bookIface, fn: 'getSeries', args: [id] })));
    const series = ids.map((id, i) => {
      const s = structs[i]!;
      const stock = findStock(s.underlying);
      return {
        id: id.toString(),
        underlying: s.underlying,
        symbol: stock?.symbol ?? null,
        testSymbol: stock?.testSymbol ?? null,
        decimals: stock?.decimals ?? 8,
        expiry: Number(s.expiry),
        isCall: s.isCall,
        strike: Number(s.strike) / 1e8,
        settled: s.settled,
        settlementPrice: s.settled ? Number(s.settlementPrice) / 1e8 : null,
        openInterest: ethers.formatEther(s.openInterest),
      };
    });

    const [orderIds, orderStructs] = (await book.getOrders(1n, nextOrderId)) as [bigint[], { maker: string; isBuy: boolean; id: bigint; price: bigint; remaining: bigint }[]];
    const orders = orderIds.map((oid, i) => ({
      orderId: oid.toString(),
      maker: orderStructs[i].maker,
      isBuy: orderStructs[i].isBuy,
      seriesId: orderStructs[i].id.toString(),
      price: cash(orderStructs[i].price), // USD per share
      remaining: ethers.formatEther(orderStructs[i].remaining),
    }));

    let user = null;
    if (address) {
      const per = await multicall<bigint>(
        ids.flatMap((id) => [
          { target: OPTIONS_BOOK_ADDRESS, iface: bookIface, fn: 'balanceOf', args: [address, id] },
          { target: OPTIONS_BOOK_ADDRESS, iface: bookIface, fn: 'shortSize', args: [address, id] },
          { target: OPTIONS_BOOK_ADDRESS, iface: bookIface, fn: 'cashFlow', args: [address, id] },
        ]),
      );
      const underlyings = [...new Set(series.map((s) => s.underlying.toLowerCase()))];
      const bals = await multicall<bigint>([
        { target: CASH_TOKEN.address, iface: b20Iface, fn: 'balanceOf', args: [address] },
        ...underlyings.map((u) => ({ target: u, iface: b20Iface, fn: 'balanceOf', args: [address] })),
      ]);
      // Spread shorts (struct getter: decode all three fields, so call directly rather than via multicall).
      const spreads = await Promise.all(
        series.map((s) => book.hedges(address, BigInt(s.id)) as Promise<{ hedgeId: bigint; size: bigint; extra: bigint }>),
      );
      user = {
        address,
        cash: cash(bals[0] ?? 0n),
        stockBalances: Object.fromEntries(
          underlyings.map((u, i) => [u, Number(ethers.formatUnits(bals[i + 1] ?? 0n, findStock(u)?.decimals ?? 8))]),
        ),
        positions: series
          .map((s, i) => ({
            seriesId: s.id,
            long: ethers.formatEther(per[i * 3] ?? 0n),
            short: ethers.formatEther(per[i * 3 + 1] ?? 0n),
            spreadShort: ethers.formatEther(spreads[i]?.size ?? 0n),
            spreadHedgeId: spreads[i]?.size ? spreads[i].hedgeId.toString() : null,
            cashFlowUsd: cash(per[i * 3 + 2] ?? 0n),
          }))
          .filter((p) => Number(p.long) > 0 || Number(p.short) > 0 || Number(p.spreadShort) > 0 || p.cashFlowUsd !== 0),
      };
    }

    return NextResponse.json({
      deployed: true,
      address: OPTIONS_BOOK_ADDRESS,
      fees: { openFeePerShare: cash(openFeePerShare), minFee: cash(minFee), maxFee: cash(maxFee) },
      feesCollectedUsd: cash(feesCollected),
      series,
      orders,
      user,
    });
  } catch (e) {
    console.error('GET /api/options/book failed', e);
    return NextResponse.json({ error: 'Failed to read the options order book' }, { status: 502 });
  }
}
