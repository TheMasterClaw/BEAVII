import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { CASH_TOKEN, DEPLOYMENT, HAS_OPTIONS, HAS_OPTIONS_BOOK, OPTIONS_ADDRESS, OPTIONS_BOOK_ADDRESS } from '@/config/base-sepolia';
import BookJSON from '@/lib/abis/OptionsBook.json';
import PoolJSON from '@/lib/abis/StockOptions.json';
import { getBaseSepoliaProvider } from '@/lib/stock-vault';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const poolIface = new ethers.Interface(PoolJSON.abi);
const bookIface = new ethers.Interface(BookJSON.abi);
/** The public Base Sepolia RPC caps eth_getLogs at 200 blocks (override like the activity indexer: ACTIVITY_LOG_RANGE). */
const RANGE = Math.max(1, Math.min(10_000, Number(process.env.ACTIVITY_LOG_RANGE) || 200));
const PARALLEL = 8; // windows per round; the RPC allows ~25 calls/s shared with the rest of the app
const BUDGET_MS = 20_000; // per request; the cursor resumes on the next call

interface Cached {
  next: number; // next block to scan
  logs: ethers.Log[];
}
const scanned = new Map<string, Cached>(); // per contract, per server instance

/** All logs of `address` from its deploy block, scanned incrementally (in-order windows) and cached. */
async function logsOf(address: string, fromBlock: number, deadline: number) {
  const provider = getBaseSepoliaProvider();
  const head = await provider.getBlockNumber();
  const c = scanned.get(address) ?? { next: fromBlock, logs: [] };
  while (c.next <= head && Date.now() < deadline) {
    const windows: [number, number][] = [];
    for (let f = c.next; f <= head && windows.length < PARALLEL; f += RANGE) windows.push([f, Math.min(f + RANGE - 1, head)]);
    const results = await Promise.allSettled(windows.map(([f, t]) => provider.getLogs({ address, fromBlock: f, toBlock: t })));
    // keep only the leading run of successful windows so the cursor never skips a failed range
    let ok = 0;
    while (ok < results.length && results[ok].status === 'fulfilled') ok++;
    for (let i = 0; i < ok; i++) c.logs.push(...(results[i] as PromiseFulfilledResult<ethers.Log[]>).value);
    if (ok === 0) break; // RPC trouble: try again on the next request
    c.next = windows[ok - 1][1] + 1;
  }
  scanned.set(address, c);
  return { logs: c.logs, complete: c.next > head };
}

interface LegRow {
  venue: 'pool' | 'book';
  action: string;
  seriesId: string;
  size: number;
  cash: number; // + received, - paid, for this wallet
}

/**
 * GET /api/options/history?address=0x..
 * A wallet's options activity across the pool and the order book, as "order chains": each transaction is one order
 * (a multi-leg combo is one order), and orders that touch the same option series are linked, so a roll joins the old
 * and the new position into one chain from first open to final close. Net cash per order and per chain.
 */
export async function GET(req: NextRequest) {
  const address = req.nextUrl.searchParams.get('address')?.toLowerCase();
  if (!address || !ethers.isAddress(address)) return NextResponse.json({ error: 'address required' }, { status: 400 });
  if (!HAS_OPTIONS && !HAS_OPTIONS_BOOK) return NextResponse.json({ chains: [], complete: true });
  const usdc = (v: bigint) => Number(ethers.formatUnits(BigInt(v), CASH_TOKEN.decimals));
  const size = (v: bigint) => Number(ethers.formatEther(v));
  const me = (a: string) => a.toLowerCase() === address;

  const deadline = Date.now() + BUDGET_MS;
  try {
    const byTx = new Map<string, { block: number; legs: LegRow[]; combo: boolean }>();
    const add = (log: ethers.Log, leg: LegRow) => {
      const row = byTx.get(log.transactionHash) ?? { block: log.blockNumber, legs: [], combo: false };
      row.legs.push(leg);
      byTx.set(log.transactionHash, row);
    };
    let complete = true;

    if (HAS_OPTIONS) {
      const { logs, complete: done } = await logsOf(OPTIONS_ADDRESS, DEPLOYMENT.options?.deployBlock ?? 0, deadline);
      complete &&= done;
      for (const log of logs) {
        const ev = poolIface.parseLog(log);
        if (!ev) continue;
        const a = ev.args;
        if (ev.name === 'Bought' && me(a.buyer)) add(log, { venue: 'pool', action: 'Buy to open', seriesId: a.id.toString(), size: size(a.size), cash: -usdc(BigInt(a.premium) + BigInt(a.fee)) });
        if (ev.name === 'Sold' && me(a.seller)) add(log, { venue: 'pool', action: 'Sell to close', seriesId: a.id.toString(), size: size(a.size), cash: usdc(a.proceeds) });
        if (ev.name === 'Exercised' && me(a.holder)) add(log, { venue: 'pool', action: 'Exercise', seriesId: a.id.toString(), size: size(a.size), cash: usdc(a.payout) });
      }
    }

    if (HAS_OPTIONS_BOOK) {
      const { logs, complete: done } = await logsOf(OPTIONS_BOOK_ADDRESS, DEPLOYMENT.optionsBook?.deployBlock ?? 0, deadline);
      complete &&= done;
      const orderInfo = new Map<string, { maker: string; series: string; isBuy: boolean }>();
      for (const log of logs) {
        const ev = bookIface.parseLog(log);
        if (!ev) continue;
        const a = ev.args;
        switch (ev.name) {
          case 'OrderPosted':
            orderInfo.set(a.orderId.toString(), { maker: a.maker, series: a.id.toString(), isBuy: a.isBuy });
            break;
          case 'OrderFilled': {
            const o = orderInfo.get(a.orderId.toString());
            if (!o) break;
            // taker side
            if (me(a.taker)) {
              const takerBuys = !o.isBuy;
              add(log, {
                venue: 'book',
                action: takerBuys ? (a.takerOpened ? 'Buy to open' : 'Buy to close') : a.takerOpened ? 'Sell to open' : 'Sell to close',
                seriesId: o.series,
                size: size(a.size),
                cash: takerBuys ? -usdc(BigInt(a.cash) + BigInt(a.fee)) : usdc(BigInt(a.cash) - BigInt(a.fee)),
              });
            }
            // maker side (their resting order got filled)
            if (me(o.maker)) {
              add(log, { venue: 'book', action: o.isBuy ? 'Bid filled (buy)' : 'Ask filled (sell)', seriesId: o.series, size: size(a.size), cash: o.isBuy ? -usdc(a.cash) : usdc(a.cash) });
            }
            break;
          }
          case 'Combo':
            if (me(a.taker)) {
              const row = byTx.get(log.transactionHash);
              if (row) row.combo = true;
            }
            break;
          case 'Exercised':
            if (me(a.holder)) add(log, { venue: 'book', action: 'Exercise', seriesId: a.id.toString(), size: size(a.size), cash: 0 });
            break;
          case 'Redeemed':
            if (me(a.writer)) add(log, { venue: 'book', action: 'Redeem collateral', seriesId: a.id.toString(), size: size(a.size), cash: 0 });
            break;
        }
      }
      // Combo events come after their fills in the same tx: mark again in a second pass.
      for (const log of logs) {
        const ev = bookIface.parseLog(log);
        if (ev?.name === 'Combo' && me(ev.args.taker)) {
          const row = byTx.get(log.transactionHash);
          if (row) row.combo = true;
        }
      }
    }

    // Link orders that share a series (union-find) into chains.
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      const p = parent.get(x) ?? x;
      if (p === x) return x;
      const r = find(p);
      parent.set(x, r);
      return r;
    };
    const union = (a: string, b: string) => parent.set(find(a), find(b));
    for (const row of byTx.values()) {
      const ids = [...new Set(row.legs.map((l) => l.seriesId))];
      for (const id of ids) if (!parent.has(id)) parent.set(id, id);
      for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
    }

    const provider = getBaseSepoliaProvider();
    const blocks = [...new Set([...byTx.values()].map((r) => r.block))];
    const times = new Map<number, number>();
    await Promise.all(blocks.slice(-200).map(async (b) => times.set(b, (await provider.getBlock(b))?.timestamp ?? 0)));

    const chains = new Map<string, { seriesIds: Set<string>; orders: unknown[]; netCash: number; lastBlock: number }>();
    for (const [hash, row] of [...byTx.entries()].sort((a, b) => a[1].block - b[1].block)) {
      const root = find(row.legs[0].seriesId);
      const c = chains.get(root) ?? { seriesIds: new Set<string>(), orders: [], netCash: 0, lastBlock: 0 };
      const net = row.legs.reduce((s, l) => s + l.cash, 0);
      row.legs.forEach((l) => c.seriesIds.add(l.seriesId));
      const actions = row.legs.map((l) => l.action);
      const isRoll = actions.some((a) => a.includes('close')) && actions.some((a) => a.includes('open')) && new Set(row.legs.map((l) => l.seriesId)).size > 1;
      c.orders.push({ txHash: hash, time: times.get(row.block) ?? null, combo: row.combo, roll: isRoll, legs: row.legs, netCash: net });
      c.netCash += net;
      c.lastBlock = row.block;
      chains.set(root, c);
    }

    return NextResponse.json({
      complete,
      chains: [...chains.values()]
        .sort((a, b) => b.lastBlock - a.lastBlock)
        .map((c) => ({ seriesIds: [...c.seriesIds], orders: c.orders, netCash: c.netCash })),
    });
  } catch (e) {
    console.error('GET /api/options/history failed', e);
    return NextResponse.json({ error: 'Failed to read options history' }, { status: 502 });
  }
}
