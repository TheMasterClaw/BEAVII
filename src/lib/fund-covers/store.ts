/**
 * Manager-uploaded ITF cover images, keyed by vault address (lowercase). Images are small (resized in the browser to
 * at most COVER_MAX_BYTES) so they are stored inline as base64. Backend, first configured wins (same env as the other
 * stores): Supabase, Upstash Redis / Vercel KV, else a .data/ file in local dev. On Vercel without a database, uploads
 * are disabled (the store is null) because serverless disk is not persistent; funds then keep their default art.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { CoverType } from './message';

export interface FundCover {
  address: string; // lowercase vault
  mime: CoverType;
  data: string; // base64
  updatedAt: number; // ms
  updatedBy: string; // lowercase manager wallet
}

interface Store {
  get(address: string): Promise<FundCover | null>;
  /** address -> updatedAt, for building cover URLs in fund lists without loading image bytes. */
  versions(): Promise<Record<string, number>>;
  put(c: FundCover): Promise<void>;
}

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
  async get(address: string) {
    const res = await this.req(`fund_covers?address=eq.${encodeURIComponent(address)}&select=*`);
    if (!res.ok) throw new Error(`fund covers: ${res.status} ${await res.text()}`);
    const r = ((await res.json()) as Record<string, unknown>[])[0];
    return r
      ? {
          address: String(r.address),
          mime: r.mime as CoverType,
          data: String(r.data),
          updatedAt: Date.parse(String(r.updated_at)),
          updatedBy: String(r.updated_by),
        }
      : null;
  }
  async versions() {
    const res = await this.req('fund_covers?select=address,updated_at&limit=10000');
    if (!res.ok) throw new Error(`fund covers: ${res.status} ${await res.text()}`);
    const rows = (await res.json()) as { address: string; updated_at: string }[];
    return Object.fromEntries(rows.map((r) => [r.address, Date.parse(r.updated_at)]));
  }
  async put(c: FundCover) {
    const res = await this.req('fund_covers?on_conflict=address', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: JSON.stringify({
        address: c.address,
        mime: c.mime,
        data: c.data,
        updated_at: new Date(c.updatedAt).toISOString(),
        updated_by: c.updatedBy,
      }),
    });
    if (!res.ok) throw new Error(`fund covers: ${res.status} ${await res.text()}`);
  }
}

class RedisStore implements Store {
  private dataKey = 'beavii:fund-covers';
  private versionKey = 'beavii:fund-cover-versions';
  constructor(private url: string, private token: string) {}
  private async cmd<T = unknown>(...args: (string | number)[]): Promise<T> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      cache: 'no-store',
    });
    const body = (await res.json()) as { result?: T; error?: string };
    if (!res.ok || body.error) throw new Error(`fund covers: ${body.error ?? res.status}`);
    return body.result as T;
  }
  async get(address: string) {
    const v = await this.cmd<string | null>('HGET', this.dataKey, address);
    return v ? (JSON.parse(v) as FundCover) : null;
  }
  async versions() {
    // HGETALL comes back as a flat [field, value, field, value, ...] list over REST.
    const flat = (await this.cmd<string[]>('HGETALL', this.versionKey)) ?? [];
    const out: Record<string, number> = {};
    for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = Number(flat[i + 1]);
    return out;
  }
  async put(c: FundCover) {
    await this.cmd('HSET', this.dataKey, c.address, JSON.stringify(c));
    await this.cmd('HSET', this.versionKey, c.address, c.updatedAt);
  }
}

class FileStore implements Store {
  private file = path.join(process.cwd(), '.data', 'fund-covers.json');
  private async all(): Promise<Record<string, FundCover>> {
    try {
      return JSON.parse(await fs.readFile(this.file, 'utf8')) as Record<string, FundCover>;
    } catch {
      return {};
    }
  }
  async get(address: string) {
    return (await this.all())[address] ?? null;
  }
  async versions() {
    return Object.fromEntries(Object.values(await this.all()).map((c) => [c.address, c.updatedAt]));
  }
  async put(c: FundCover) {
    const all = await this.all();
    all[c.address] = c;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(all), { mode: 0o600 });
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
  else if (process.env.VERCEL) store = null;
  else store = new FileStore();
  return store;
}

// Fund lists read versions on every request; a short per-instance cache keeps that to one store read per window.
let versionCache: { at: number; map: Record<string, number> } | null = null;
const VERSION_TTL_MS = 10_000;

export const fundCovers = {
  enabled: () => backend() !== null,
  async get(address: string) {
    return (await backend()?.get(address.toLowerCase())) ?? null;
  },
  async versions(): Promise<Record<string, number>> {
    const b = backend();
    if (!b) return {};
    if (versionCache && Date.now() - versionCache.at < VERSION_TTL_MS) return versionCache.map;
    const map = await b.versions();
    versionCache = { at: Date.now(), map };
    return map;
  },
  async put(c: FundCover) {
    const b = backend();
    if (!b) throw new Error('cover images need a database (Supabase or Redis)');
    await b.put({ ...c, address: c.address.toLowerCase() });
    versionCache = null;
  },
};
