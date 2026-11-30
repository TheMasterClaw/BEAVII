/**
 * User-imported Base tokens (and their Base Sepolia test copies). Backend, first configured wins (same env as the
 * other stores): Supabase, Upstash Redis / Vercel KV, else a .data/ file in local dev. On Vercel without a database,
 * imports are disabled (the store is null) because serverless disk is not persistent.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { TestStock } from '@/config/base-sepolia';

export interface ImportedAsset {
  mainnetAddress: string; // lowercase
  address: string; // Base Sepolia test copy
  symbol: string;
  testSymbol: string;
  name: string;
  decimals: number;
  iconUrl?: string | null;
  importedBy?: string | null;
  liquidityUsd?: number | null;
  createdAt: string;
}

interface Store {
  all(): Promise<ImportedAsset[]>;
  put(a: ImportedAsset): Promise<void>;
}

class SupabaseStore implements Store {
  constructor(private url: string, private key: string) {}
  private req(p: string, init: RequestInit = {}) {
    return fetch(`${this.url}/rest/v1/${p}`, {
      ...init,
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      cache: 'no-store',
    });
  }
  async all() {
    const res = await this.req('imported_assets?select=*&order=created_at.asc&limit=5000');
    if (!res.ok) throw new Error(`imported assets: ${res.status} ${await res.text()}`);
    const rows = (await res.json()) as Record<string, unknown>[];
    return rows.map((r) => ({
      mainnetAddress: String(r.mainnet_address),
      address: String(r.address),
      symbol: String(r.symbol),
      testSymbol: String(r.test_symbol),
      name: String(r.name),
      decimals: Number(r.decimals),
      iconUrl: (r.icon_url as string) ?? null,
      importedBy: (r.imported_by as string) ?? null,
      liquidityUsd: (r.liquidity_usd as number) ?? null,
      createdAt: String(r.created_at),
    }));
  }
  async put(a: ImportedAsset) {
    const res = await this.req('imported_assets?on_conflict=mainnet_address', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        mainnet_address: a.mainnetAddress,
        address: a.address,
        symbol: a.symbol,
        test_symbol: a.testSymbol,
        name: a.name,
        decimals: a.decimals,
        icon_url: a.iconUrl ?? null,
        imported_by: a.importedBy ?? null,
        liquidity_usd: a.liquidityUsd ?? null,
        created_at: a.createdAt,
      }),
    });
    if (!res.ok) throw new Error(`imported assets: ${res.status} ${await res.text()}`);
  }
}

class RedisStore implements Store {
  private key = 'beavii:imported-assets';
  constructor(private url: string, private token: string) {}
  private async cmd<T = unknown>(...args: (string | number)[]): Promise<T> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      cache: 'no-store',
    });
    const body = (await res.json()) as { result?: T; error?: string };
    if (!res.ok || body.error) throw new Error(`imported assets: ${body.error ?? res.status}`);
    return body.result as T;
  }
  async all() {
    const vals = await this.cmd<string[]>('HVALS', this.key);
    return (vals ?? []).map((v) => JSON.parse(v) as ImportedAsset).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  async put(a: ImportedAsset) {
    await this.cmd('HSET', this.key, a.mainnetAddress, JSON.stringify(a));
  }
}

class FileStore implements Store {
  private file = path.join(process.cwd(), '.data', 'imported-assets.json');
  async all() {
    try {
      return JSON.parse(await fs.readFile(this.file, 'utf8')) as ImportedAsset[];
    } catch {
      return [];
    }
  }
  async put(a: ImportedAsset) {
    const list = (await this.all()).filter((x) => x.mainnetAddress !== a.mainnetAddress);
    list.push(a);
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(list, null, 2), { mode: 0o600 });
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

// Short in-process cache: price sync, ETF pages and the asset list all read this.
let cache: { at: number; list: ImportedAsset[] } | null = null;
const TTL_MS = 30_000;

export const importedAssets = {
  enabled: () => backend() !== null,
  async all(): Promise<ImportedAsset[]> {
    const b = backend();
    if (!b) return [];
    if (cache && Date.now() - cache.at < TTL_MS) return cache.list;
    const list = await b.all();
    cache = { at: Date.now(), list };
    return list;
  },
  async put(a: ImportedAsset) {
    const b = backend();
    if (!b) throw new Error('imports need a database (Supabase or Redis)');
    await b.put({ ...a, mainnetAddress: a.mainnetAddress.toLowerCase() });
    cache = null;
  },
};

/** Same shape as the static stock/crypto catalog, so callers can treat imports like any other asset. */
export function importedToTestStock(a: ImportedAsset): TestStock {
  return {
    kind: 'crypto',
    symbol: a.symbol,
    testSymbol: a.testSymbol,
    name: a.name,
    address: a.address,
    mainnetAddress: a.mainnetAddress,
    decimals: a.decimals,
    iconUrl: a.iconUrl ?? undefined,
    priceSource: 'dex',
    imported: true,
  };
}

/** findStock() plus imported tokens. Server-only (reads the store). */
export async function findAsset(addressOrSymbol: string): Promise<TestStock | undefined> {
  const { findStock } = await import('@/config/base-sepolia');
  const hit = findStock(addressOrSymbol);
  if (hit) return hit;
  const k = addressOrSymbol.toLowerCase();
  const a = (await importedAssets.all().catch(() => [])).find(
    (x) => x.address.toLowerCase() === k || x.mainnetAddress === k || x.testSymbol.toLowerCase() === k || x.symbol.toLowerCase() === k,
  );
  return a ? importedToTestStock(a) : undefined;
}
