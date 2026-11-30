/**
 * DEX market data for Base mainnet tokens, from DexScreener (keyless, ~300 req/min, 30 tokens per request).
 * Used to price user-imported launchpad tokens (Clanker, Zora, Virtuals, ...) that CoinMarketCap doesn't track.
 */
const DEXSCREENER = 'https://api.dexscreener.com/tokens/v1/base';
const BATCH = 30;

export interface DexMarket {
  address: string; // lowercase Base mainnet token
  name: string;
  symbol: string;
  priceUsd: number;
  liquidityUsd: number; // USD liquidity of the deepest pool where this token is the base token
  pairCreatedAt: number | null; // unix ms, that pool's creation time
  pairAddress: string;
  dexId: string;
  imageUrl?: string;
}

interface DexPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  priceUsd?: string;
  pairCreatedAt?: number;
  baseToken: { address: string; name: string; symbol: string };
  liquidity?: { usd?: number };
  info?: { imageUrl?: string };
}

/** Deepest Base pool per token where the token is the base asset (so priceUsd is that token's price). */
export async function fetchDexMarkets(addresses: string[], init?: RequestInit): Promise<Map<string, DexMarket>> {
  const out = new Map<string, DexMarket>();
  const wanted = [...new Set(addresses.map((a) => a.toLowerCase()))];
  for (let i = 0; i < wanted.length; i += BATCH) {
    const batch = wanted.slice(i, i + BATCH);
    const res = await fetch(`${DEXSCREENER}/${batch.join(',')}`, { cache: 'no-store', ...init });
    if (!res.ok) throw new Error(`DexScreener ${res.status}`);
    const pairs = (await res.json()) as DexPair[];
    for (const p of Array.isArray(pairs) ? pairs : []) {
      const addr = p.baseToken?.address?.toLowerCase();
      const price = Number(p.priceUsd);
      const liq = p.liquidity?.usd ?? 0;
      if (p.chainId !== 'base' || !addr || !batch.includes(addr) || !(price > 0)) continue;
      const prev = out.get(addr);
      if (prev && prev.liquidityUsd >= liq) continue;
      out.set(addr, {
        address: addr,
        name: p.baseToken.name,
        symbol: p.baseToken.symbol,
        priceUsd: price,
        liquidityUsd: liq,
        pairCreatedAt: p.pairCreatedAt ?? null,
        pairAddress: p.pairAddress,
        dexId: p.dexId,
        imageUrl: p.info?.imageUrl,
      });
    }
  }
  return out;
}
