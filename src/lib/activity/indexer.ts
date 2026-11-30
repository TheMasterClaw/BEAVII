/**
 * Turns ITF vault events into activity-feed rows.
 *
 * Live path: after a wallet transaction confirms, the browser posts its hash to /api/activity and the server
 * ingests that receipt (ingestTx). The server reads the receipt from the chain itself and keeps only logs emitted
 * by verified vaults, so a client can't forge activity. The agent gateway ingests its own trades the same way.
 *
 * Backfill: syncActivity walks every block from the oldest ITF's creation. The public RPC caps eth_getLogs at 200
 * blocks and Base Sepolia makes 5 blocks a second, so a day of chain is ~2,200 calls: run it as a one-off
 * (scripts/backfill-activity.ts), not on a schedule. With a private RPC (BASE_SEPOLIA_RPC_URL) raise
 * ACTIVITY_LOG_RANGE. Logs are filtered by topic, not address, so ITFs launched mid-scan are never missed;
 * each new emitter is checked once with factory.isVault and remembered.
 */
import { ethers } from 'ethers';
import { CASH_TOKEN, findStock } from '@/config/base-sepolia';
import { ETF_FACTORY_ABI, ETF_FACTORY_ADDRESS, FACTORY_DEPLOYED, LEGACY_FACTORY_ADDRESSES, bpsToPct } from '@/lib/etf';
import { STOCK_VAULT_ABI, getBaseSepoliaProvider } from '@/lib/stock-vault';
import { blockAtTime } from '@/lib/chain-time';
import { activityStore, type ActivityEvent, type ActivityKind, type IndexerState } from './store';

const PARALLEL = 4;
/** getLogs calls per second. The public RPC allows 25/s shared with every other read the app makes. */
const callsPerSecond = () => Math.max(1, Number(process.env.ACTIVITY_RPC_RPS) || 15);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_REJECTED = 2_000;

const iface = new ethers.Interface(STOCK_VAULT_ABI);
const EVENTS = ['Initialized', 'Deposited', 'Withdrawn', 'Rebalanced', 'WeightsUpdated', 'AssetAdded', 'AssetRemoved', 'FeesQueued', 'FeesUpdated', 'FeesPaid'] as const;
const TOPICS = EVENTS.map((name) => iface.getEvent(name)!.topicHash);

const logRange = () => Math.max(1, Math.min(10_000, Number(process.env.ACTIVITY_LOG_RANGE) || 200));
const n18 = (x: bigint) => Number(ethers.formatEther(x));
const sym = (token: string) => findStock(token)?.symbol ?? `${token.slice(0, 6)}…`;
const feeLine = (m: bigint, e: bigint, x: bigint) => `${bpsToPct(Number(m))}/yr · entry ${bpsToPct(Number(e))} · exit ${bpsToPct(Number(x))}`;

function factories() {
  return FACTORY_DEPLOYED ? [ETF_FACTORY_ADDRESS, ...LEGACY_FACTORY_ADDRESSES] : [];
}

/** Block of the oldest ITF's creation across all factories. Nothing to index before it. */
async function startBlock(): Promise<number | null> {
  const provider = getBaseSepoliaProvider();
  let oldest = Infinity;
  for (const addr of factories()) {
    const all: string[] = await new ethers.Contract(addr, ETF_FACTORY_ABI, provider).allETFs();
    if (!all.length) continue;
    const created = Number(await new ethers.Contract(all[0], STOCK_VAULT_ABI, provider).createdAt());
    oldest = Math.min(oldest, created);
  }
  return Number.isFinite(oldest) ? Math.max(0, (await blockAtTime(oldest, { provider })) - 10) : null;
}

/** Exact timestamps for the blocks that carry events (events are sparse, so this is a handful of calls). */
async function blockTimes(blocks: number[]) {
  const provider = getBaseSepoliaProvider();
  const out = new Map<number, number>();
  const uniq = [...new Set(blocks)];
  for (let i = 0; i < uniq.length; i += 5) {
    const chunk = uniq.slice(i, i + 5);
    // The public RPC's 25/s limit is shared with everything else on this IP: retry with backoff.
    for (let attempt = 1; ; attempt++) {
      try {
        const got = await Promise.all(chunk.map((n) => provider.getBlock(n)));
        got.forEach((b, j) => out.set(chunk[j], b?.timestamp ?? Math.floor(Date.now() / 1000)));
        break;
      } catch (e) {
        if (attempt >= 4) throw e;
        await sleep(1000 * attempt);
      }
    }
  }
  return out;
}

async function isOurVault(address: string) {
  const provider = getBaseSepoliaProvider();
  for (const f of factories()) if (await new ethers.Contract(f, ETF_FACTORY_ABI, provider).isVault(address)) return true;
  return false;
}

type RawLog = { address: string; topics: readonly string[]; data: string; blockNumber: number; index: number; transactionHash: string };

const FEE_KINDS = ['management', 'entry', 'exit'] as const;

/**
 * Decode one vault log into activity rows. Every FeesPaid becomes a 'fee' record (the manager's share, for earnings
 * history); a management accrual worth showing also becomes a feed row.
 */
export function toActivities(log: RawLog, t: number): ActivityEvent[] {
  const main = toActivity(log, t);
  const fee = toFeeRecord(log, t);
  return [main, fee].filter((e): e is ActivityEvent => e !== null);
}

function toFeeRecord(log: RawLog, t: number): ActivityEvent | null {
  let parsed: ethers.LogDescription | null = null;
  try {
    parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
  } catch {
    return null;
  }
  if (parsed?.name !== 'FeesPaid') return null;
  const { kind, managerShares, protocolShares, valueUsd } = parsed.args;
  const total = n18(managerShares) + n18(protocolShares);
  const managerUsd = total > 0 ? (n18(valueUsd) * n18(managerShares)) / total : 0;
  return {
    id: `${log.transactionHash.toLowerCase()}:${log.index}:fee`,
    etf: log.address.toLowerCase(),
    block: log.blockNumber,
    logIndex: log.index,
    t,
    tx: log.transactionHash.toLowerCase(),
    kind: 'fee',
    actor: null,
    usd: managerUsd,
    shares: n18(managerShares),
    detail: FEE_KINDS[Number(kind)] ?? 'management',
  };
}

/** Decode one vault log into a feed event, or null for logs the feed doesn't show (entry / exit fee splits). */
export function toActivity(log: RawLog, t: number): ActivityEvent | null {
  let parsed: ethers.LogDescription | null;
  try {
    parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
  } catch {
    return null;
  }
  if (!parsed) return null;
  const a = parsed.args;
  const base = {
    id: `${log.transactionHash.toLowerCase()}:${log.index}`,
    etf: log.address.toLowerCase(),
    block: log.blockNumber,
    logIndex: log.index,
    t,
    tx: log.transactionHash.toLowerCase(),
    actor: null as string | null,
    usd: null as number | null,
    shares: null as number | null,
    detail: null as string | null,
  };
  const ev = (kind: ActivityKind, extra: Partial<ActivityEvent> = {}): ActivityEvent => ({ ...base, kind, ...extra });

  switch (parsed.name) {
    case 'Initialized':
      return ev('launch', { actor: String(a.manager).toLowerCase(), detail: `${a.name} (${a.symbol})` });
    case 'Deposited':
      return ev('buy', { actor: String(a.user).toLowerCase(), usd: n18(a.valueUsd), shares: n18(a.shares) });
    case 'Withdrawn': {
      const out = String(a.tokenOut).toLowerCase();
      const actor = String(a.user).toLowerCase();
      if (out === ethers.ZeroAddress) return ev('redeem-in-kind', { actor, shares: n18(a.shares) });
      const isCash = out === CASH_TOKEN.address.toLowerCase();
      return ev('redeem', {
        actor,
        shares: n18(a.shares),
        usd: isCash ? Number(ethers.formatUnits(a.amountOut, CASH_TOKEN.decimals)) : null,
        detail: isCash ? null : `for ${sym(out)}`,
      });
    }
    case 'Rebalanced':
      return ev('rebalance', { usd: n18(a.totalValueUsd) });
    case 'WeightsUpdated': {
      const tokens = a.tokens as string[];
      const weights = a.weights as bigint[];
      const parts = tokens.map((tk, i) => ({ s: sym(tk), w: Number(weights[i]) })).filter((p) => p.w > 0).sort((x, y) => y.w - x.w);
      const shown = parts.slice(0, 6).map((p) => `${p.s} ${bpsToPct(p.w, 0)}`).join(' · ');
      return ev('weights', { detail: parts.length > 6 ? `${shown} · +${parts.length - 6} more` : shown });
    }
    case 'AssetAdded':
      return ev('asset-added', { detail: sym(a.token) });
    case 'AssetRemoved':
      return ev('asset-removed', { detail: sym(a.token) });
    case 'FeesQueued':
      return ev('fees-queued', { detail: `${feeLine(a.managementFeeBps, a.entryFeeBps, a.exitFeeBps)}, live ${new Date(Number(a.eta) * 1000).toISOString().slice(0, 10)}` });
    case 'FeesUpdated':
      return ev('fees-updated', { detail: feeLine(a.managementFeeBps, a.entryFeeBps, a.exitFeeBps) });
    case 'FeesPaid':
      // Entry and exit fees ride along with a buy / redeem already in the feed; only management accrual stands alone.
      // Accrual runs on every buy and redeem, mostly for fractions of a cent: keep only amounts worth showing.
      if (Number(a.kind) !== 0 || n18(a.valueUsd) < 0.01) return null;
      return ev('management-fee', { usd: n18(a.valueUsd), shares: n18(a.managerShares) + n18(a.protocolShares) });
    default:
      return null;
  }
}

export interface SyncResult {
  enabled: boolean;
  cursor: number | null;
  head: number | null;
  behindBlocks: number;
  indexed: number;
}

/**
 * Scan forward from the cursor until caught up or out of time. Safe to run concurrently (writes are idempotent),
 * but callers should still take the `activity:sync` cooldown so readers don't stampede the RPC.
 */
export async function syncActivity({ budgetMs = 20_000, onProgress }: { budgetMs?: number; onProgress?: (r: SyncResult) => void } = {}): Promise<SyncResult> {
  if (!activityStore.enabled() || !FACTORY_DEPLOYED) return { enabled: false, cursor: null, head: null, behindBlocks: 0, indexed: 0 };
  const deadline = Date.now() + budgetMs;
  const provider = getBaseSepoliaProvider();
  const head = await provider.getBlock('latest');
  if (!head) throw new Error('activity: no head block');
  const state: IndexerState = await activityStore.getState();
  const start = state.cursor ?? (await startBlock());
  if (start === null) return { enabled: true, cursor: null, head: head.number, behindBlocks: 0, indexed: 0 };
  let cursor: number = start;

  const vaults = new Set(state.vaults);
  const rejected = new Set(state.rejected);
  const range = logRange();
  let indexed = 0;

  const minRoundMs = (PARALLEL * 1000) / callsPerSecond();
  let failures = 0;
  let rounds = 0;
  const save = () => activityStore.setState({ cursor, vaults: [...vaults], rejected: [...rejected].slice(-MAX_REJECTED) });

  try {
    while (cursor <= head.number && Date.now() < deadline) {
      const started = Date.now();
      const windows: [number, number][] = [];
      for (let i = 0, from = cursor; i < PARALLEL && from <= head.number; i++, from += range) windows.push([from, Math.min(head.number, from + range - 1)]);
      const results = await Promise.allSettled(windows.map(([fromBlock, toBlock]) => provider.getLogs({ fromBlock, toBlock, topics: [TOPICS] })));

      // Only advance past a contiguous run of successful windows, so a failed window is retried.
      const logs: ethers.Log[] = [];
      let next: number = cursor;
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r.status !== 'fulfilled') {
          if (failures === 0) console.warn(`[activity] getLogs ${windows[i][0]}-${windows[i][1]} failed: ${(r.reason as Error)?.message?.slice(0, 160)}`);
          break;
        }
        logs.push(...r.value);
        next = windows[i][1] + 1;
      }
      if (next === cursor) {
        // Usually the RPC's per-second limit. Back off and retry within the budget; give up after a few in a row.
        if (++failures >= 5) break;
        await sleep(1000 * failures);
        continue;
      }
      failures = 0;

      let events: ActivityEvent[];
      try {
        for (const emitter of new Set(logs.map((l) => l.address.toLowerCase()))) {
          if (vaults.has(emitter) || rejected.has(emitter)) continue;
          ((await isOurVault(emitter)) ? vaults : rejected).add(emitter);
        }
        const ours = logs.filter((l) => vaults.has(l.address.toLowerCase()));
        const times = await blockTimes(ours.map((l) => l.blockNumber));
        events = ours.flatMap((l) => toActivities(l, times.get(l.blockNumber)!));
        await activityStore.put(events);
      } catch (e) {
        // Same as a failed window: keep the cursor, back off, retry this range.
        console.warn(`[activity] processing ${cursor}-${next - 1} failed: ${(e as Error).message?.slice(0, 160)}`);
        if (++failures >= 5) break;
        await sleep(1000 * failures);
        continue;
      }
      indexed += events.length;
      cursor = next;
      if (++rounds % 10 === 0 || events.length) {
        await save();
        onProgress?.({ enabled: true, cursor, head: head.number, behindBlocks: head.number - cursor + 1, indexed });
      }
      const wait = minRoundMs - (Date.now() - started);
      if (wait > 0) await sleep(wait);
    }
  } finally {
    await save();
  }

  return { enabled: true, cursor, head: head.number, behindBlocks: Math.max(0, head.number - cursor + 1), indexed };
}

// ---------------------------------------------------------------- live ingestion

const vaultCache = new Map<string, boolean>();

async function isVaultCached(address: string) {
  const a = address.toLowerCase();
  if (!vaultCache.has(a)) {
    const state = await activityStore.getState();
    vaultCache.set(a, state.vaults.includes(a) || (await isOurVault(a)));
  }
  return vaultCache.get(a)!;
}

/**
 * Read a mined transaction's receipt and store the activity it produced. Returns the events stored (none for a
 * transaction that touched no ITF, e.g. an approval), or null if the RPC doesn't have the receipt yet.
 */
export async function ingestTx(hash: string): Promise<ActivityEvent[] | null> {
  if (!activityStore.enabled() || !FACTORY_DEPLOYED) return [];
  const provider = getBaseSepoliaProvider();
  const receipt = await provider.getTransactionReceipt(hash);
  if (!receipt) return null;
  if (receipt.status !== 1) return [];
  const topics = new Set(TOPICS);
  const candidates = receipt.logs.filter((l) => topics.has(l.topics[0]));
  if (!candidates.length) return [];
  const ours: typeof candidates = [];
  for (const l of candidates) if (await isVaultCached(l.address)) ours.push(l);
  if (!ours.length) return [];
  const block = await provider.getBlock(receipt.blockNumber);
  const t = block?.timestamp ?? Math.floor(Date.now() / 1000);
  const events = ours.flatMap((l) => toActivities(l, t));
  await activityStore.put(events);
  return events;
}

/** Test hook. */
export function __resetVaultCache() {
  vaultCache.clear();
}
