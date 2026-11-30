/**
 * Onchain ITF activity (buys, redemptions, rebalances, weight and fee changes), indexed from vault events by
 * ./indexer.ts. Holds public chain data only.
 * Backend, first configured wins (same env as NAV history): Supabase, Upstash Redis / Vercel KV, else .data/ file.
 * On Vercel without a database, activity is off.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export type ActivityKind =
  | 'launch'
  | 'buy'
  | 'redeem'
  | 'redeem-in-kind'
  | 'rebalance'
  | 'weights'
  | 'asset-added'
  | 'asset-removed'
  | 'fees-queued'
  | 'fees-updated'
  | 'management-fee'
  /** Every fee payment (detail: management | entry | exit; usd: the manager's share). Not shown in feeds. */
  | 'fee';

export interface ActivityEvent {
  id: string; // `${tx}:${logIndex}`, unique per event
  etf: string; // lowercase vault
  block: number;
  logIndex: number;
  t: number; // unix seconds
  tx: string;
  kind: ActivityKind;
  actor: string | null; // lowercase address that acted (buyer, redeemer); null for vault-level events
  usd: number | null; // USD value moved, when known
  shares: number | null;
  detail: string | null; // human summary for weights / fees / assets
}

export interface ActivityQuery {
  etfs?: string[];
  actor?: string;
  /** Only these kinds. Without it, everything except 'fee' (fee records are for earnings history, not feeds). */
  kinds?: ActivityKind[];
  limit: number;
}

export const MAX_QUERY = 1000;
/** Does an event match a query's kind filter? */
export const kindMatches = (kind: ActivityKind, kinds?: ActivityKind[]) => (kinds?.length ? kinds.includes(kind) : kind !== 'fee');

/** Indexer progress and the vault allowlist (emitters confirmed with factory.isVault). */
export interface IndexerState {
  cursor: number | null; // next block to scan
  vaults: string[];
  rejected: string[]; // emitters that matched a topic but are not our vaults
}

interface Store {
  put(events: ActivityEvent[]): Promise<void>;
  query(q: ActivityQuery): Promise<ActivityEvent[]>;
  getState(): Promise<IndexerState>;
  setState(s: IndexerState): Promise<void>;
}

const EMPTY_STATE: IndexerState = { cursor: null, vaults: [], rejected: [] };
const newestFirst = (a: ActivityEvent, b: ActivityEvent) => b.block - a.block || b.logIndex - a.logIndex;
const score = (e: ActivityEvent) => e.block * 1000 + e.logIndex; // < 2^53 for any realistic block height

// ---------------------------------------------------------------- Supabase
class SupabaseStore implements Store {
  constructor(private url: string, private key: string) {}
  private req(p: string, init: RequestInit & { prefer?: string } = {}) {
    return fetch(`${this.url}/rest/v1/${p}`, {
      ...init,
      headers: {
        apikey: this.key,
        Authorization: `Bearer ${this.key}`,
        'Content-Type': 'application/json',
        ...(init.prefer ? { Prefer: init.prefer } : {}),
      },
      cache: 'no-store',
    });
  }
  private async ok(res: Response) {
    if (!res.ok) throw new Error(`activity: ${res.status} ${await res.text()}`);
    return res;
  }
  async put(events: ActivityEvent[]) {
    if (!events.length) return;
    const rows = events.map((e) => ({ id: e.id, etf: e.etf, block: e.block, log_index: e.logIndex, t: new Date(e.t * 1000).toISOString(), kind: e.kind, actor: e.actor, data: e }));
    await this.ok(await this.req('etf_activity?on_conflict=id', { method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal', body: JSON.stringify(rows) }));
  }
  async query({ etfs, actor, kinds, limit }: ActivityQuery) {
    const f: string[] = [];
    if (etfs?.length) f.push(`etf=in.(${etfs.map(encodeURIComponent).join(',')})`);
    if (actor) f.push(`actor=eq.${encodeURIComponent(actor)}`);
    f.push(kinds?.length ? `kind=in.(${kinds.join(',')})` : 'kind=neq.fee');
    const res = await this.ok(await this.req(`etf_activity?${[...f, 'select=data', 'order=block.desc,log_index.desc', `limit=${limit}`].join('&')}`));
    return ((await res.json()) as { data: ActivityEvent }[]).map((r) => r.data);
  }
  async getState() {
    const res = await this.ok(await this.req('indexer_state?key=eq.activity&select=value'));
    return ((await res.json()) as { value: IndexerState }[])[0]?.value ?? EMPTY_STATE;
  }
  async setState(s: IndexerState) {
    await this.ok(
      await this.req('indexer_state?on_conflict=key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: JSON.stringify({ key: 'activity', value: s, updated_at: new Date().toISOString() }),
      }),
    );
  }
}

// ---------------------------------------------------------------- Redis: sorted sets per ITF, per actor, and global
class RedisStore implements Store {
  constructor(private url: string, private token: string) {}
  private async pipeline(cmds: (string | number)[][]) {
    if (!cmds.length) return [];
    const res = await fetch(`${this.url.replace(/\/$/, '')}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`activity: redis ${res.status}`);
    const out = (await res.json()) as { result?: unknown; error?: string }[];
    const err = out.find((r) => r.error);
    if (err) throw new Error(`activity: redis ${err.error}`);
    return out.map((r) => r.result);
  }
  async put(events: ActivityEvent[]) {
    const cmds: (string | number)[][] = [];
    for (const e of events) {
      const m = JSON.stringify(e);
      if (e.kind === 'fee') {
        cmds.push(['ZADD', `beavii:act:fee:${e.etf}`, score(e), m]);
        continue;
      }
      cmds.push(['ZADD', `beavii:act:etf:${e.etf}`, score(e), m], ['ZADD', 'beavii:act:all', score(e), m]);
      if (e.actor) cmds.push(['ZADD', `beavii:act:actor:${e.actor}`, score(e), m]);
    }
    for (let i = 0; i < cmds.length; i += 300) await this.pipeline(cmds.slice(i, i + 300));
  }
  async query({ etfs, actor, kinds, limit }: ActivityQuery) {
    const feesOnly = kinds?.length === 1 && kinds[0] === 'fee';
    if (feesOnly && !etfs?.length) return []; // fee records are kept per ITF only
    const keys = feesOnly
      ? etfs!.map((a) => `beavii:act:fee:${a}`)
      : actor
        ? [`beavii:act:actor:${actor}`]
        : etfs?.length
          ? etfs.map((a) => `beavii:act:etf:${a}`)
          : ['beavii:act:all'];
    // Over-fetch when filtering by kind, since the sets mix kinds.
    const fetchN = kinds?.length && !feesOnly ? Math.min(MAX_QUERY, limit * 5) : limit;
    const lists = (await this.pipeline(keys.map((k) => ['ZRANGE', k, '+inf', '-inf', 'BYSCORE', 'REV', 'LIMIT', 0, fetchN]))) as string[][];
    let out = lists.flat().map((s) => JSON.parse(s) as ActivityEvent);
    if (actor && etfs?.length) out = out.filter((e) => etfs.includes(e.etf));
    out = out.filter((e) => kindMatches(e.kind, kinds));
    return out.sort(newestFirst).slice(0, limit);
  }
  async getState() {
    const [raw] = (await this.pipeline([['GET', 'beavii:act:state']])) as (string | null)[];
    return raw ? (JSON.parse(raw) as IndexerState) : EMPTY_STATE;
  }
  async setState(s: IndexerState) {
    await this.pipeline([['SET', 'beavii:act:state', JSON.stringify(s)]]);
  }
}

// ---------------------------------------------------------------- JSON file (dev)
type FileData = { state: IndexerState; events: ActivityEvent[] };
const FILE_CAP = 50_000;

class FileStore implements Store {
  private file = path.join(process.cwd(), '.data', 'activity.json');
  private queue: Promise<unknown> = Promise.resolve();
  private async read(): Promise<FileData> {
    try {
      return JSON.parse(await fs.readFile(this.file, 'utf8')) as FileData;
    } catch {
      return { state: EMPTY_STATE, events: [] };
    }
  }
  private update(fn: (d: FileData) => void) {
    const run = this.queue.then(async () => {
      const d = await this.read();
      fn(d);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(this.file, JSON.stringify(d), { mode: 0o600 });
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  put(events: ActivityEvent[]) {
    return this.update((d) => {
      const seen = new Set(d.events.map((e) => e.id));
      d.events.push(...events.filter((e) => !seen.has(e.id)));
      d.events.sort(newestFirst);
      d.events.length = Math.min(d.events.length, FILE_CAP);
    });
  }
  async query({ etfs, actor, kinds, limit }: ActivityQuery) {
    const set = etfs?.length ? new Set(etfs) : null;
    return (await this.read()).events
      .filter((e) => (!set || set.has(e.etf)) && (!actor || e.actor === actor) && kindMatches(e.kind, kinds))
      .slice(0, limit);
  }
  async getState() {
    return (await this.read()).state;
  }
  setState(s: IndexerState) {
    return this.update((d) => {
      d.state = s;
    });
  }
}

let store: Store | null | undefined;
function backend(): Store | null {
  if (store !== undefined) return store;
  const supaUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (supaUrl && supaKey) store = new SupabaseStore(supaUrl.replace(/\/$/, ''), supaKey);
  else if (url && token) store = new RedisStore(url, token);
  else if (process.env.VERCEL) store = null; // serverless disk is not persistent
  else store = new FileStore();
  return store;
}

const lower = (a: string) => a.toLowerCase();

export const activityStore = {
  enabled: () => backend() !== null,
  put: (events: ActivityEvent[]) => backend()?.put(events) ?? Promise.resolve(),
  query: (q: ActivityQuery) =>
    backend()?.query({ ...q, etfs: q.etfs?.map(lower), actor: q.actor && lower(q.actor), limit: Math.min(MAX_QUERY, Math.max(1, q.limit)) }) ??
    Promise.resolve([] as ActivityEvent[]),
  getState: () => backend()?.getState() ?? Promise.resolve(EMPTY_STATE),
  setState: (s: IndexerState) => backend()?.setState(s) ?? Promise.resolve(),
};

/** Test hook. */
export function __resetActivityStore() {
  store = undefined;
}
