/**
 * Ethers helpers for the Base Sepolia tokenized-stock vault and B-20 test tokens.
 * Server-side (uses ethers); client components use @/lib/abis/client. Signing lives in getStockAgentSigner().
 */
import { ethers } from 'ethers';
import VaultJSON from '@/lib/abis/StockBasketVault.json';
import { B20_ABI } from '@/lib/abis/b20';
import { BASE_SEPOLIA, CASH_TOKEN, EXCHANGE_ADDRESS, STOCK_VAULT } from '@/config/base-sepolia';
import { DEFAULT_SLIPPAGE_BPS, minCashOut, minSharesOut } from '@/lib/etf-shared';
import { FailoverJsonRpcProvider, fallbackRpcUrls } from '@/lib/rpc-failover';

export const STOCK_VAULT_ABI = VaultJSON.abi as ethers.InterfaceAbi;

export { B20_ABI };

export const MINT_ROLE = ethers.id('MINT_ROLE');

/** Public Base Sepolia RPC: the default primary, and the last fallback when BASE_SEPOLIA_RPC_URL is a private node. */
export const PUBLIC_BASE_SEPOLIA_RPC = 'https://sepolia.base.org';

let readProvider: ethers.JsonRpcProvider | null = null;
/** Reads and the agent signer. Fails over to BASE_SEPOLIA_RPC_FALLBACK_URLS only when the primary node is down. */
export function getBaseSepoliaProvider() {
  if (!readProvider) {
    const primary = process.env.BASE_SEPOLIA_RPC_URL || BASE_SEPOLIA.rpcUrl;
    readProvider = new FailoverJsonRpcProvider(
      primary,
      fallbackRpcUrls(primary, PUBLIC_BASE_SEPOLIA_RPC),
      { chainId: BASE_SEPOLIA.chainId, name: 'base-sepolia' },
      { staticNetwork: true },
    );
  }
  return readProvider;
}

export function getStockVault(runner: ethers.ContractRunner = getBaseSepoliaProvider()) {
  return new ethers.Contract(STOCK_VAULT.address, STOCK_VAULT_ABI, runner);
}

export function getB20(address: string, runner: ethers.ContractRunner = getBaseSepoliaProvider()) {
  return new ethers.Contract(address, B20_ABI, runner);
}

export function getCashToken(runner?: ethers.ContractRunner) {
  return getB20(CASH_TOKEN.address, runner);
}

/**
 * Server-only: the agent wallet (price pusher + rebalancer, MINT_ROLE for the faucet).
 * It must NOT be the deployer: the deployer owns the exchange and factory and admins every token, so it never
 * belongs in the web server's env. In production a missing or deployer-equal STOCK_AGENT_PRIVATE_KEY fails closed.
 * Local dev may fall back to DEPLOYER_PRIVATE_KEY. Create the agent key with `node scripts/setup-agent-key.mjs`.
 */
export function getStockAgentSigner() {
  if (typeof window !== 'undefined') throw new Error('getStockAgentSigner is server-only');
  const agentKey = process.env.STOCK_AGENT_PRIVATE_KEY;
  const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;
  if (process.env.NODE_ENV === 'production') {
    if (!agentKey) throw new Error('STOCK_AGENT_PRIVATE_KEY is not set (the deployer key is not used in production)');
    if (deployerKey && agentKey.toLowerCase() === deployerKey.toLowerCase()) {
      throw new Error('STOCK_AGENT_PRIVATE_KEY must differ from DEPLOYER_PRIVATE_KEY; remove the deployer key from this environment');
    }
  }
  const key = agentKey || deployerKey;
  if (!key) throw new Error('Set STOCK_AGENT_PRIVATE_KEY in .env.local (run scripts/setup-agent-key.mjs)');
  return new PaddedGasWallet(key, getBaseSepoliaProvider());
}

/**
 * Gas limit with headroom. Vault calls make nested calls into the B-20 precompiles, which only receive 63/64 of the
 * remaining gas, so the bare eth_estimateGas figure can run out onchain (a rebalance used 249,612 of a 253,653 limit
 * and reverted). Unused gas is refunded, so the padding costs nothing.
 */
export const padGasLimit = (estimate: bigint) => (estimate * BigInt(13)) / BigInt(10) + BigInt(20_000);

/** ethers Wallet whose automatic gas limits are padded (populateTransaction calls this.estimateGas). */
export class PaddedGasWallet extends ethers.Wallet {
  override async estimateGas(tx: ethers.TransactionRequest): Promise<bigint> {
    return padGasLimit(await super.estimateGas(tx));
  }
}

/** USD (8-decimal, Chainlink convention) from a float NAV. */
export const toPrice8 = (usd: number) => ethers.parseUnits(usd.toFixed(8), 8);

// ---------------------------------------------------------------- slippage quotes

export { DEFAULT_SLIPPAGE_BPS };

async function navAndFees(vault: ethers.Contract) {
  const [nav, fees] = await Promise.all([vault.getNetAssetValue() as Promise<bigint>, vault.fees()]);
  return { nav, entryBps: BigInt(fees.entryFeeBps), exitBps: BigInt(fees.exitFeeBps) };
}

/** minSharesOut for depositWithMin(cash), quoted at the vault's current onchain NAV. */
export async function quoteMinShares(vault: ethers.Contract, cashAmount: bigint, cashDecimals: number, slippageBps = DEFAULT_SLIPPAGE_BPS) {
  const { nav, entryBps } = await navAndFees(vault);
  return minSharesOut(nav, entryBps, cashAmount, cashDecimals, slippageBps);
}

/** minAmountOut for withdraw(shares, cash), quoted at the vault's current onchain NAV. */
export async function quoteMinCashOut(vault: ethers.Contract, shares: bigint, cashDecimals: number, slippageBps = DEFAULT_SLIPPAGE_BPS) {
  const { nav, exitBps } = await navAndFees(vault);
  return minCashOut(nav, exitBps, shares, cashDecimals, slippageBps);
}

// ---------------------------------------------------------------- shared StockExchange (price feed + issuer)

export const STOCK_EXCHANGE_ABI = [
  'function cashToken() view returns (address)',
  'function isListed(address token) view returns (bool)',
  'function price(address token) view returns (uint256)',
  'function priceUpdatedAt(address token) view returns (uint256)',
  'function maxPriceAge() view returns (uint256)',
  'function getListedTokens() view returns (address[])',
  'function setPrices(address[] tokens, uint256[] prices)',
] as const;

export function getStockExchange(runner: ethers.ContractRunner = getBaseSepoliaProvider()) {
  return new ethers.Contract(EXCHANGE_ADDRESS, STOCK_EXCHANGE_ABI, runner);
}

// ---------------------------------------------------------------- Multicall3 (same address on every chain)
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const multicallIface = new ethers.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])',
]);

/**
 * Batched eth_call. Each call returns its decoded first output, or null if it reverted.
 * Split into chunks so a 415-token read stays well under RPC limits.
 */
export async function multicall<T = unknown>(
  calls: { target: string; iface: ethers.Interface; fn: string; args?: unknown[] }[],
  chunkSize = 400,
): Promise<(T | null)[]> {
  const provider = getBaseSepoliaProvider();
  const out: (T | null)[] = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    const chunk = calls.slice(i, i + chunkSize);
    const data = multicallIface.encodeFunctionData('aggregate3', [
      chunk.map((c) => ({ target: c.target, allowFailure: true, callData: c.iface.encodeFunctionData(c.fn, c.args ?? []) })),
    ]);
    const raw = await provider.call({ to: MULTICALL3, data });
    const [results] = multicallIface.decodeFunctionResult('aggregate3', raw);
    results.forEach((r: { success: boolean; returnData: string }, j: number) => {
      if (!r.success || r.returnData === '0x') return out.push(null);
      try {
        out.push(chunk[j].iface.decodeFunctionResult(chunk[j].fn, r.returnData)[0] as T);
      } catch {
        out.push(null);
      }
    });
  }
  return out;
}

export const b20Iface = new ethers.Interface(B20_ABI);
export const exchangeIface = new ethers.Interface(STOCK_EXCHANGE_ABI);
