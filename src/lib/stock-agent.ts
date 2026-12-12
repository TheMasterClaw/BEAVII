/**
 * Server-only stock-agent actions shared by /api/stocks/agent and the legacy /api/flow/rebalance route.
 * Call these directly; never proxy to another route with the secret attached.
 */
import { timingSafeEqual } from 'node:crypto';
import { ethers } from 'ethers';
import { CRYPTOS, EXCHANGE_ADDRESS, HAS_EXCHANGE, PRICE_GUARD_ADDRESS, STOCKS, findStock } from '@/config/base-sepolia';
import { fetchAllStockPrices } from '@/lib/stock-prices';
import { getBaseTokenizedStocks, getQuotesById } from '@/lib/coinmarketcap';
import { fetchDexMarkets } from '@/lib/dex-price';
import { importedAssets } from '@/lib/imported-assets/store';
import { crossCheckPrices, type Reference } from '@/lib/price-crosscheck';
import { exchangeIface, getStockAgentSigner, getStockExchange, getStockVault, multicall, toPrice8 } from '@/lib/stock-vault';
import { recordNavSnapshots } from '@/lib/nav-history/record';
import { invalidateEtfCache } from '@/lib/etf-cache';
import { withSignerLock } from '@/lib/signer-lock';
import { takeCooldown } from '@/lib/rate-limit';
import { pickStockPrice } from '@/lib/market-session';

/**
 * True when the request carries `Authorization: Bearer <secret>` for either STOCK_AGENT_SECRET (manual/agent calls)
 * or CRON_SECRET (Vercel sends this one on cron invocations). Constant-time compare.
 */
export function isAgentAuthorized(req: Request): boolean {
  const got = Buffer.from(req.headers.get('authorization') ?? '');
  return [process.env.STOCK_AGENT_SECRET, process.env.CRON_SECRET].some((secret) => {
    if (!secret) return false;
    const want = Buffer.from(`Bearer ${secret}`);
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

const PRICE_BATCH = 100;

/**
 * Serializes everything that signs with the agent key (price sync, rebalance, faucet, gas top-ups, options, imports),
 * so concurrent requests don't read the same pending nonce and collide: an in-process queue first, then the
 * cross-instance store lock (see @/lib/signer-lock), so waiting in this instance doesn't poll the store.
 * Not re-entrant: never call it from inside another withAgentSigner callback.
 */
let signerQueue: Promise<unknown> = Promise.resolve();
export function withAgentSigner<T>(fn: () => Promise<T>): Promise<T> {
  const locked = () => withSignerLock(fn);
  const run = signerQueue.then(locked, locked);
  signerQueue = run.catch(() => undefined);
  return run;
}

/**
 * Largest move (vs the current onchain price) pushed automatically. Prices are mint/redeem prices for every ITF, so
 * one bad tick from an upstream feed (Yahoo spark is unofficial) would let anyone mint or redeem at a wrong price.
 * Bigger moves (splits, real crashes) are held back and reported; push them with syncPrices({ force: true }).
 */
const MAX_PRICE_MOVE = 0.25;

/**
 * Incremental sync (the per-minute schedule): push a token only when its price moved at least PRICE_MIN_MOVE_BPS
 * from the onchain price, or its onchain price is older than PRICE_REFRESH_SEC. Pushing all ~415 prices every minute
 * would cost ~0.06 testnet ETH a day; most of them have not moved (markets closed, or under a tick).
 */
const MIN_MOVE = Math.max(0, Number(process.env.PRICE_MIN_MOVE_BPS ?? 10)) / 10_000;
const REFRESH_SEC = Math.max(60, Number(process.env.PRICE_REFRESH_SEC ?? 3600));

/**
 * Push a live price for every listed test stock onto the shared StockExchange:
 * Coinbase NAV where published, else underlying market price x multiplier. Batched ~100 per tx.
 */
export async function syncPrices(opts: { force?: boolean; onlyChanged?: boolean } = {}) {
  const result = await withAgentSigner(() => syncPricesUnlocked(opts));
  if (!result.updated) return result; // nothing moved: NAVs and caches are unchanged
  invalidateEtfCache(); // every ITF's NAV just moved
  // NAV only moves when prices do, so snapshot it now for the history charts. History keeps one point per ITF per
  // hour, so the per-minute incremental sync snapshots at most every NAV_SNAPSHOT_EVERY_MS (shared across instances)
  // instead of rewriting the same hourly point up to 60 times. Full syncs always snapshot. Best effort: never fails
  // the sync.
  const snapshot = !opts.onlyChanged || (await takeCooldown('nav-snapshot', NAV_SNAPSHOT_EVERY_MS).catch(() => null)) === null;
  if (snapshot) await recordNavSnapshots().catch((e) => console.error('nav history: snapshot after price sync failed', e));
  return { ...result, navSnapshot: snapshot };
}

const NAV_SNAPSHOT_EVERY_MS = 15 * 60_000;

/** Smallest crypto price pushed: the exchange uses 8 decimals, so below this one tick is over 1% of the price. */
const MIN_CRYPTO_PRICE = 1e-6;

type PriceRow = { address: string; symbol: string; price: number; source: 'nav' | 'market' | 'onchain' | 'cmc' | 'dex' };


/** Imported tokens stop being priced (their price goes stale) while their deepest pool is under this. Half the import
 *  floor, so normal liquidity swings don't flap them on and off. */
const MIN_IMPORTED_LIQUIDITY_USD = 25_000;

/** Live prices for every deployed test token: stocks (Coinbase NAV / market) and crypto (CoinMarketCap, by CMC id).
 *  Each source fails on its own, so a CMC outage never blocks stock prices and vice versa. */
async function fetchLivePrices(): Promise<{ rows: PriceRow[]; errors: string[]; reference: Map<string, Reference> }> {
  const errors: string[] = [];
  const imported = await importedAssets.all().catch((e) => (errors.push(`imported: ${(e as Error).message}`), []));
  const stockTokens = STOCKS.filter((s) => s.address && s.mainnetAddress).map((s) => s.mainnetAddress);
  const [stocks, cryptos, baseTokens, dex, stockDex] = await Promise.all([
    fetchAllStockPrices(0).catch((e) => (errors.push(`stocks: ${(e as Error).message}`), null)),
    CRYPTOS.length
      ? // Cached 5 min: an uncached quote per sync would spend ~1,440 CMC credits a day on the per-minute schedule.
        getQuotesById(CRYPTOS.map((c) => c.cmcId!).filter(Boolean), 300).catch((e) => (errors.push(`crypto: ${(e as Error).message}`), null))
      : Promise.resolve(null),
    // Second source for market-derived stock prices: CMC's quote for the real token on Base mainnet. Optional.
    getBaseTokenizedStocks().catch((e) => (errors.push(`reference: ${(e as Error).message}`), null)),
    // User-imported Base launchpad tokens: DEX price of their deepest pool.
    imported.length
      ? fetchDexMarkets(imported.map((a) => a.mainnetAddress)).catch((e) => (errors.push(`dex: ${(e as Error).message}`), null))
      : Promise.resolve(null),
    // 24/7 price of the real stock tokens on Base, used outside the US regular session. Optional.
    stockTokens.length ? fetchDexMarkets(stockTokens).catch((e) => (errors.push(`stock dex: ${(e as Error).message}`), null)) : Promise.resolve(null),
  ]);
  const now = Date.now();
  const byMainnet = new Map((baseTokens ?? []).map((t) => [t.baseAddress, t]));
  const reference = new Map<string, Reference>();
  for (const s of STOCKS) {
    const t = s.mainnetAddress ? byMainnet.get(s.mainnetAddress.toLowerCase()) : undefined;
    if (t) reference.set(s.symbol, { price: t.price, updatedAt: t.lastUpdated });
  }
  const rows: PriceRow[] = [];
  for (const s of STOCKS) {
    if (!s.address) continue;
    const d = s.mainnetAddress ? stockDex?.get(s.mainnetAddress.toLowerCase()) : undefined;
    const p = pickStockPrice(stocks?.prices[s.symbol], d, now);
    if (p) rows.push({ address: s.address, symbol: s.symbol, price: p.price, source: p.source });
  }
  for (const c of CRYPTOS) {
    const q = c.cmcId ? cryptos?.[c.cmcId] : undefined;
    if (c.address && q && Number.isFinite(q.price) && q.price >= MIN_CRYPTO_PRICE) rows.push({ address: c.address, symbol: c.testSymbol, price: q.price, source: 'cmc' });
  }
  const thin: string[] = [];
  for (const a of imported) {
    const m = dex?.get(a.mainnetAddress);
    if (!m || !(m.priceUsd >= MIN_CRYPTO_PRICE)) continue;
    if (m.liquidityUsd < MIN_IMPORTED_LIQUIDITY_USD) thin.push(a.testSymbol);
    else rows.push({ address: a.address, symbol: a.testSymbol, price: m.priceUsd, source: 'dex' });
  }
  if (thin.length) errors.push(`dex: not pricing ${thin.length} imported tokens with under $${MIN_IMPORTED_LIQUIDITY_USD.toLocaleString('en-US')} liquidity (${thin.slice(0, 10).join(', ')})`);
  return { rows, errors, reference };
}

async function syncPricesUnlocked({ force = false, onlyChanged = false }: { force?: boolean; onlyChanged?: boolean } = {}) {
  if (!HAS_EXCHANGE) throw new Error('StockExchange not deployed yet');
  const { rows: fetched, errors, reference } = await fetchLivePrices();
  if (errors.length) console.warn('price sync: a price source failed', errors);
  // force skips this the same way it skips MAX_PRICE_MOVE (a split can make both sources disagree for a day).
  const check = force ? { accepted: fetched, diverged: [], verified: 0, unverified: 0 } : crossCheckPrices(fetched, reference);
  const live = check.accepted;
  if (check.diverged.length) console.warn(`price sync: held back ${check.diverged.length} prices that disagree with CoinMarketCap`, check.diverged.slice(0, 20));
  const signer = getStockAgentSigner();
  // With a PriceGuard deployed, the agent key is not a price agent on the exchange any more: it prices through the
  // guard, which skips any update more than its band (±25%/day) from the token's anchor. Same setPrices signature.
  const priceTarget = PRICE_GUARD_ADDRESS ? new ethers.Contract(PRICE_GUARD_ADDRESS, PRICE_GUARD_ABI, signer) : getStockExchange(signer);
  const state = await multicall<boolean | bigint>(
    live.flatMap((s) => [
      { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'isListed', args: [s.address] },
      { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'price', args: [s.address] },
      { target: EXCHANGE_ADDRESS, iface: exchangeIface, fn: 'priceUpdatedAt', args: [s.address] },
    ]),
  );
  const held: { symbol: string; onchain: number; next: number }[] = [];
  const nowSec = Math.floor(Date.now() / 1000);
  let listed = 0;
  let unchanged = 0;
  const rows = live.filter((s, i) => {
    if (!state[i * 3]) return false;
    listed++;
    const onchain = Number(state[i * 3 + 1] ?? 0n) / 1e8;
    const next = s.price;
    if (!force && onchain > 0 && Math.abs(next / onchain - 1) > MAX_PRICE_MOVE) {
      held.push({ symbol: s.symbol, onchain, next });
      return false;
    }
    const age = nowSec - Number(state[i * 3 + 2] ?? 0n);
    if (onlyChanged && onchain > 0 && age < REFRESH_SEC && Math.abs(next / onchain - 1) < MIN_MOVE) {
      unchanged++;
      return false;
    }
    return true;
  });
  if (held.length) console.warn(`price sync: held back ${held.length} moves over ${MAX_PRICE_MOVE * 100}%`, held.slice(0, 20));
  if (!listed) throw new Error(`No listed tokens with prices${errors.length ? ` (${errors.join('; ')})` : ''}`);

  let nonce = await signer.getNonce('pending');
  const txs = [];
  for (let i = 0; i < rows.length; i += PRICE_BATCH) {
    const batch = rows.slice(i, i + PRICE_BATCH);
    txs.push(await priceTarget.setPrices(batch.map((s) => s.address), batch.map((s) => toPrice8(s.price)), { nonce: nonce++ }));
  }
  const receipts = await Promise.all(txs.map((t) => t.wait()));
  // txs is empty when an incremental sync found nothing to push.
  const skipped = PRICE_GUARD_ADDRESS ? guardSkips(receipts) : [];
  if (skipped.length) console.warn(`price sync: the price guard skipped ${skipped.length} out-of-band updates`, skipped.slice(0, 20));
  const count = (src: PriceRow['source']) => rows.filter((s) => s.source === src).length;
  return {
    txHashes: txs.map((t) => t.hash),
    txHash: txs.length ? txs[txs.length - 1].hash : null,
    updated: rows.length,
    unchanged,
    fromNav: count('nav'),
    fromMarket: count('market'),
    fromOnchain: count('onchain'),
    fromCmc: count('cmc'),
    fromDex: count('dex'),
    sourceErrors: errors,
    heldBack: held.map((h) => h.symbol),
    diverged: check.diverged.map((d) => d.symbol),
    marketVerified: check.verified,
    marketUnverified: check.unverified,
    guardSkipped: skipped,
  };
}

const PRICE_GUARD_ABI = [
  'function setPrices(address[] tokens, uint256[] prices) returns (uint256 accepted)',
  'event PriceSkipped(address indexed token, uint256 anchor, uint256 proposed, uint8 reason)',
];
const guardIface = new ethers.Interface(PRICE_GUARD_ABI);

/** Symbols the guard refused, from its PriceSkipped events. */
function guardSkips(receipts: (ethers.TransactionReceipt | null)[]) {
  const out: string[] = [];
  for (const r of receipts) {
    for (const log of r?.logs ?? []) {
      if (log.address.toLowerCase() !== PRICE_GUARD_ADDRESS.toLowerCase()) continue;
      const ev = guardIface.parseLog(log);
      if (ev?.name !== 'PriceSkipped') continue;
      const token = String(ev.args.token).toLowerCase();
      out.push(findStock(token)?.symbol ?? token);
    }
  }
  return out;
}

/** Sync prices, then rebalance the flagship vault (the agent key must be an authorized agent on it). */
export function rebalanceFlagship() {
  return withAgentSigner(async () => {
    const prices = await syncPricesUnlocked();
    const tx = await getStockVault(getStockAgentSigner()).rebalance();
    await tx.wait();
    invalidateEtfCache();
    return { priceTx: prices.txHash, txHash: tx.hash as string };
  });
}
