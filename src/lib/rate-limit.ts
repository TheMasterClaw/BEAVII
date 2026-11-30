/**
 * Fixed-window counters shared by every server instance: agent gateway rate limits, faucet cooldowns and caps,
 * translate limits. Serverless instances don't share memory, so per-instance Maps let a client multiply its limit
 * by the number of warm instances.
 *
 * Backend, first configured wins (same env as the agent store): Upstash Redis / Vercel KV over REST, then Supabase
 * (`rate_limit_hit` RPC from supabase/migrations), else process memory (local dev). If the shared backend errors,
 * the call falls back to memory and logs once, so an outage degrades to the old per-instance limits instead of
 * failing every request.
 */

export type Hit = { count: number; resetAt: number };

interface Backend {
  hit(key: string, windowMs: number): Promise<Hit>;
  clear(key: string): Promise<void>;
}

// ---------------------------------------------------------------- memory (dev, and fallback)
class MemoryBackend implements Backend {
  private windows = new Map<string, Hit>();

  async hit(key: string, windowMs: number) {
    const now = Date.now();
    if (this.windows.size > 50_000) for (const [k, w] of this.windows) if (w.resetAt <= now) this.windows.delete(k);
    const cur = this.windows.get(key);
    const next = cur && cur.resetAt > now ? { count: cur.count + 1, resetAt: cur.resetAt } : { count: 1, resetAt: now + windowMs };
    this.windows.set(key, next);
    return next;
  }
  async clear(key: string) {
    this.windows.delete(key);
  }
}

// ---------------------------------------------------------------- Redis (Upstash REST / Vercel KV)
class RedisBackend implements Backend {
  constructor(private url: string, private token: string) {}

  private async pipeline(cmds: (string | number)[][]) {
    const res = await fetch(`${this.url.replace(/\/$/, '')}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`rate limit: redis ${res.status}`);
    const out = (await res.json()) as { result?: unknown; error?: string }[];
    const err = out.find((r) => r.error);
    if (err) throw new Error(`rate limit: redis ${err.error}`);
    return out.map((r) => r.result);
  }

  async hit(key: string, windowMs: number) {
    const k = `beavii:rl:${key}`;
    // SET NX starts the window with its expiry; INCR counts; PTTL says when it resets. Works on any Redis version.
    const [, count, ttl] = await this.pipeline([['SET', k, 0, 'PX', windowMs, 'NX'], ['INCR', k], ['PTTL', k]]);
    return { count: Number(count), resetAt: Date.now() + Math.max(0, Number(ttl)) };
  }
  async clear(key: string) {
    await this.pipeline([['DEL', `beavii:rl:${key}`]]);
  }
}

// ---------------------------------------------------------------- Supabase (atomic upsert in an RPC)
class SupabaseBackend implements Backend {
  constructor(private url: string, private key: string) {}

  private headers() {
    return { apikey: this.key, Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' };
  }
  async hit(key: string, windowMs: number) {
    const res = await fetch(`${this.url}/rest/v1/rpc/rate_limit_hit`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ p_key: key, p_window_ms: windowMs }),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`rate limit: supabase ${res.status} ${await res.text()}`);
    const rows = (await res.json()) as { hits: number; resets_at: string }[];
    const row = Array.isArray(rows) ? rows[0] : (rows as unknown as { hits: number; resets_at: string });
    return { count: Number(row.hits), resetAt: Date.parse(row.resets_at) };
  }
  async clear(key: string) {
    await fetch(`${this.url}/rest/v1/rate_limits?key=eq.${encodeURIComponent(key)}`, {
      method: 'DELETE',
      headers: { ...this.headers(), Prefer: 'return=minimal' },
      cache: 'no-store',
    });
  }
}

// ---------------------------------------------------------------- selection
const memory = new MemoryBackend();
let shared: Backend | null | undefined;
let warned = false;

export function rateLimitBackend(): 'redis' | 'supabase' | 'memory' {
  if ((process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL) && (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN)) return 'redis';
  if ((process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) && process.env.SUPABASE_SERVICE_ROLE_KEY) return 'supabase';
  return 'memory';
}

function backend(): Backend | null {
  if (shared !== undefined) return shared;
  const kind = rateLimitBackend();
  if (kind === 'redis') {
    shared = new RedisBackend((process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL)!, (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN)!);
  } else if (kind === 'supabase') {
    shared = new SupabaseBackend((process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL)!.replace(/\/$/, ''), process.env.SUPABASE_SERVICE_ROLE_KEY!);
  } else shared = null;
  return shared;
}

async function withFallback<T>(fn: (b: Backend) => Promise<T>): Promise<T> {
  const b = backend();
  if (!b) return fn(memory);
  try {
    return await fn(b);
  } catch (e) {
    if (!warned) console.warn(`[rate-limit] shared backend failed, using per-instance memory: ${(e as Error).message}`);
    warned = true;
    return fn(memory);
  }
}

// ---------------------------------------------------------------- API

/** Count one hit in `key`'s window. Returns seconds until the window resets if this hit is over `limit`, else null. */
export async function limit(key: string, max: number, windowMs: number): Promise<number | null> {
  const { count, resetAt } = await withFallback((b) => b.hit(key, windowMs));
  return count > max ? Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)) : null;
}

/**
 * Take a cooldown slot: allowed once per `ms`. Returns null when taken, else the time the cooldown ends.
 * Undo with `releaseCooldown` if the action it guarded didn't happen.
 */
export async function takeCooldown(key: string, ms: number): Promise<Date | null> {
  const { count, resetAt } = await withFallback((b) => b.hit(`cd:${key}`, ms));
  return count > 1 ? new Date(resetAt) : null;
}

export async function releaseCooldown(key: string) {
  await withFallback((b) => b.clear(`cd:${key}`));
}

/** Test hook: forget the chosen backend and in-memory windows. */
export function __resetRateLimits() {
  shared = undefined;
  warned = false;
  (memory as unknown as { windows: Map<string, Hit> }).windows.clear();
}
