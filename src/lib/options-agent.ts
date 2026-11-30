/**
 * Server-only helpers for the StockOptions pool: reads for /api/options and agent actions (settle, set vols).
 */
import { ethers } from 'ethers';
import OptionsJSON from '@/lib/abis/StockOptions.json';
import BookJSON from '@/lib/abis/OptionsBook.json';
import { DEPLOYMENT, HAS_OPTIONS, HAS_OPTIONS_BOOK, OPTIONS_ADDRESS, OPTIONS_BOOK_ADDRESS, findStock } from '@/config/base-sepolia';
import { DEFAULT_VOLS } from '@/lib/options-math';
import { volStats } from '@/lib/options-vol';
import { getBaseSepoliaProvider, getStockAgentSigner } from '@/lib/stock-vault';
import { withAgentSigner } from '@/lib/stock-agent';

export const OPTIONS_ABI = OptionsJSON.abi as ethers.InterfaceAbi;

export function getStockOptions(runner: ethers.ContractRunner = getBaseSepoliaProvider()) {
  return new ethers.Contract(OPTIONS_ADDRESS, OPTIONS_ABI, runner);
}

/**
 * Settle every expired series that now has a settlement price. Permissionless onchain, so this only needs gas.
 * Static-calls first so a run with nothing to settle sends no transaction.
 */
export async function settleExpiredOptions() {
  if (!HAS_OPTIONS && !HAS_OPTIONS_BOOK) return { settled: 0, skipped: 'options not deployed' };
  return withAgentSigner(async () => {
    const signer = getStockAgentSigner();
    const out: { settled: number; txHash?: string; bookSettled: number; bookTxHashes: string[] } = { settled: 0, bookSettled: 0, bookTxHashes: [] };
    if (HAS_OPTIONS) {
      const options = getStockOptions(signer);
      const pending = Number(await options.settleExpired.staticCall());
      if (pending) {
        const tx = await options.settleExpired();
        await tx.wait();
        Object.assign(out, { settled: pending, txHash: tx.hash as string });
      }
    }
    if (HAS_OPTIONS_BOOK) {
      // The book has no batch settle: settle each expired, unsettled series that has a settlement price.
      const book = new ethers.Contract(OPTIONS_BOOK_ADDRESS, BookJSON.abi, signer);
      const n = Number(await book.seriesCount());
      const now = Math.floor(Date.now() / 1000);
      for (let i = 0; i < n; i++) {
        const [id, s] = await book.seriesAt(i);
        if (s.settled || Number(s.expiry) > now) continue;
        try {
          await book.settle.staticCall(id);
        } catch {
          continue; // no settlement price yet
        }
        const tx = await book.settle(id);
        await tx.wait();
        out.bookSettled++;
        out.bookTxHashes.push(tx.hash);
      }
    }
    return out;
  });
}

/**
 * Set every optionable stock's pool vol from its own 30-day realised volatility (x1.1 for a small risk premium,
 * floored at 15%), so prices track the market instead of a fixed guess. Falls back to the defaults on no history.
 */
export async function autoSetOptionVols() {
  const symbols = DEPLOYMENT.options?.underlyings?.length ? DEPLOYMENT.options.underlyings : Object.keys(DEFAULT_VOLS);
  const vols: Record<string, number> = {};
  for (const sym of symbols) {
    const stock = findStock(sym);
    if (!stock) continue;
    const st = await volStats(stock).catch(() => null);
    const rv = st?.realized30;
    vols[sym] = Number((rv && Number.isFinite(rv) ? Math.max(rv * 1.1, 0.15) : DEFAULT_VOLS[sym] ?? 0.5).toFixed(4));
  }
  return { ...(await setOptionVols(vols)), vols };
}

/** Set implied vols, e.g. { TSLAc: 0.6 } (60%). 0 stops new trades on that stock. The agent key must be authorized. */
export async function setOptionVols(vols: Record<string, number>) {
  if (!HAS_OPTIONS) throw new Error('StockOptions not deployed');
  const rows = Object.entries(vols).map(([sym, v]) => {
    const stock = findStock(sym);
    if (!stock?.address) throw new Error(`unknown stock ${sym}`);
    if (!Number.isFinite(v) || v < 0 || v > 5) throw new Error(`vol for ${sym} must be between 0 and 5 (500%)`);
    return { address: stock.address, vol: ethers.parseUnits(v.toFixed(6), 18) };
  });
  if (!rows.length) throw new Error('vols must map symbols to annualised vol, e.g. { "TSLAc": 0.6 }');
  return withAgentSigner(async () => {
    const tx = await getStockOptions(getStockAgentSigner()).setVolatilities(rows.map((r) => r.address), rows.map((r) => r.vol));
    await tx.wait();
    return { txHash: tx.hash as string, updated: rows.length };
  });
}
