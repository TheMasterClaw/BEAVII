/**
 * Server-only helpers for the StockOptions pool: reads for /api/options and agent actions (settle, set vols).
 */
import { ethers } from 'ethers';
import OptionsJSON from '@/lib/abis/StockOptions.json';
import { HAS_OPTIONS, OPTIONS_ADDRESS, findStock } from '@/config/base-sepolia';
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
  if (!HAS_OPTIONS) return { settled: 0, skipped: 'options not deployed' };
  return withAgentSigner(async () => {
    const options = getStockOptions(getStockAgentSigner());
    const pending = Number(await options.settleExpired.staticCall());
    if (!pending) return { settled: 0 };
    const tx = await options.settleExpired();
    await tx.wait();
    return { settled: pending, txHash: tx.hash as string };
  });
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
