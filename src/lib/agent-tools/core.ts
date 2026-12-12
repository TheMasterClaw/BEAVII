/**
 * Shared plumbing for agent gateway tools (src/lib/external-agents.ts and the tool modules next to this file):
 * tool types, errors, tUSDC helpers, transaction sending with readable revert messages, and per-agent trade limits.
 * Server-only.
 */
import { ethers } from 'ethers';
import { CASH_TOKEN } from '@/config/base-sepolia';
import { B20_ABI, getBaseSepoliaProvider } from '@/lib/stock-vault';
import type { AgentRecord } from '@/lib/agent-accounts/store';
import { ingestTx } from '@/lib/activity/indexer';
import { isFactoryEtf } from '@/lib/etf';

export type Kind = 'read' | 'write';
export type Args = Record<string, unknown>;
export type AgentContext = { rec: AgentRecord; wallet: ethers.Wallet };
export type AgentTool = {
  name: string;
  description: string;
  kind: Kind;
  inputSchema: Record<string, unknown>;
  run: (args: Args, ctx: AgentContext) => Promise<unknown>;
};

export class ToolError extends Error {
  constructor(message: string, public status = 400, public retryAfter?: number) {
    super(message);
  }
}

export const ZERO = BigInt(0);
export const CASH_DEC = CASH_TOKEN.decimals;
export const CASH_ABI = [...B20_ABI, 'function transferFrom(address from, address to, uint256 amount) returns (bool)'];
export const cashIface = new ethers.Interface(CASH_ABI);

export const cash = (runner: ethers.ContractRunner = getBaseSepoliaProvider()) => {
  if (!CASH_TOKEN.address) throw new ToolError('tUSDC is not deployed yet', 503);
  return new ethers.Contract(CASH_TOKEN.address, CASH_ABI, runner);
};
export const toCash = (usd: number) => ethers.parseUnits(usd.toFixed(CASH_DEC), CASH_DEC);
export const fromCash = (v: bigint) => Number(ethers.formatUnits(v, CASH_DEC));

/** Contract custom errors → what the agent should do about them. */
export const REVERTS: Record<string, string> = {
  // ITFs
  StalePrice: 'a stock price is out of date: the protocol agent refreshes prices on its schedule, retry later',
  NotAgent: 'this agent is not authorized on that ITF: the ITF manager must allow it in /dashboard/agents',
  OwnableUnauthorizedAccount: 'only the ITF manager can do this',
  EnforcedPause: 'this contract is paused',
  Slippage: 'the price moved past your limit (min out / max cost): re-quote and retry',
  BadWeights: 'weights across the whole basket must total 10000 bps',
  UnknownAsset: 'a stock is not in this ITF',
  AssetExists: 'that stock is already in this ITF',
  TooManyAssets: 'an ITF holds at most 20 stocks (including ones removed earlier)',
  UnsupportedToken: 'that stock is not listed on the BEAVII exchange',
  FeeTooHigh: 'fee above the limit (management 5%/yr, entry 1%, exit 1%)',
  FeesNotReady: 'the queued fee change is still in its 3-day notice period',
  FeesExpired: 'the queued fee change lapsed (not applied within 7 days): queue it again',
  BadName: 'name must be 1-64 characters and symbol 1-12',
  ZeroAmount: 'amount is too small',
  // Options
  NotOptionable: 'that stock has no options (no implied vol set): see get_options_market',
  BadExpiry: 'expiry must be a listed Friday 21:00 UTC, at least 1 day and at most 35 days away',
  BadStrike: 'strike must be on the strike grid and within ±50% of spot',
  TradingClosed: 'trading on this series has closed (within 1 day of expiry): hold and exercise after expiry',
  SizeTooSmall: 'size too small (minimum 0.001 shares)',
  InsufficientLiquidity: 'the options pool does not have enough free collateral for this: try a smaller size',
  TooManySeries: 'the pool has too many open series: trade an existing series (get_options_market)',
  UnknownSeries: 'unknown option series id',
  NotExpired: 'this option has not expired yet: sell it instead',
  NotSettled: 'this option is not settled yet',
  NoSettlementPrice: 'no price has been pushed since expiry yet: retry after the next daily price sync',
  ERC1155MissingApprovalForAll: 'the owner has not allowed this agent to move their options (dashboard → Agents)',
  ERC1155InsufficientBalance: 'not enough of that option',
};

/** Wait for a tx and turn reverts into readable tool errors. */
export async function send(p: Promise<ethers.ContractTransactionResponse | ethers.TransactionResponse>) {
  try {
    const tx = await p;
    const r = await tx.wait();
    if (!r || r.status !== 1) throw new ToolError(`transaction ${tx.hash} failed`, 502);
    // Feed the ITF activity log; never let that fail the tool call.
    ingestTx(r.hash).catch((e) => console.warn(`[agent-gateway] activity ingest ${r.hash}: ${(e as Error).message}`));
    return r;
  } catch (e) {
    throw revertError(e);
  }
}

/** Turn an ethers error (send or staticCall) into a ToolError. */
export function revertError(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  const err = e as { revert?: { name?: string }; shortMessage?: string; message?: string };
  const name = err.revert?.name;
  if (name) return new ToolError(REVERTS[name] ?? name, 422);
  // Not a contract revert (RPC/network trouble): ethers' full message can carry the RPC URL and its API key, so only
  // the short summary goes back to the caller.
  console.warn('[agent-gateway] transaction error', err.message);
  return new ToolError(err.shortMessage ?? 'transaction failed', 422);
}

/** First `event` emitted by `address` in a receipt, decoded with `iface`. */
export function findEvent(r: ethers.TransactionReceipt, address: string, iface: ethers.Interface, event: string): ethers.LogDescription {
  for (const log of r.logs) {
    if (log.address.toLowerCase() !== address.toLowerCase()) continue;
    try {
      const ev = iface.parseLog(log);
      if (ev?.name === event) return ev;
    } catch {
      // other event
    }
  }
  throw new ToolError(`${event} event not found`, 502);
}

/** Validate an ITF vault address made by a BEAVII factory. */
export async function etfArg(v: unknown) {
  const a = typeof v === 'string' ? v : '';
  if (!ethers.isAddress(a)) throw new ToolError('etf must be an ITF vault address (see list_etfs)');
  if (!(await isFactoryEtf(a))) throw new ToolError('etf is not a BEAVII ITF', 404);
  return ethers.getAddress(a);
}

export function positiveNumber(v: unknown, field: string) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new ToolError(`${field} must be a positive number`);
  return n;
}

export function checkLimit(ctx: AgentContext, usd: number) {
  const max = ctx.rec.limits.maxTradeUsd;
  if (max !== null && usd > max + 1e-9) throw new ToolError(`trade of $${usd.toFixed(2)} exceeds this agent's limit of $${max} (owner can change it)`, 403);
}

/** `who` is "agent" (default) or "owner": whose funds or positions a tool acts on. */
export const whose = (v: unknown): 'agent' | 'owner' => (v === 'owner' ? 'owner' : 'agent');

export const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false };
