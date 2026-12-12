// CoinMarketCap's Base contract for a coin is sometimes wrong (for Balancer it lists 0x7c6b…; the Base BAL is
// 0x4158…). Cross-check every address against CoinGecko's platform list (keyless, one request):
//   - verified:   CoinGecko has a coin with the same ticker at CMC's address
//   - corrected:  CoinGecko has exactly one coin with the same ticker and name on Base, at another address
//   - unverified: neither; the CMC address is kept and flagged (often a thin bridged copy, e.g. DOT, SHIB)
// DEX liquidity is deliberately NOT used to pick addresses: ticker squatters on Base fake $100k pools.
// Metadata only: prices use CMC ids.
const CG_LIST = 'https://api.coingecko.com/api/v3/coins/list?include_platform=true';
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export async function verifyBaseAddresses(cryptos, { log = console.log } = {}) {
  const res = await fetch(CG_LIST, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
  const cg = (await res.json()).filter((c) => c.platforms?.base);
  // address -> tickers CoinGecko has there (verified = same ticker at the same address)
  const cgAddresses = new Map();
  for (const c of cg) {
    const a = c.platforms.base.toLowerCase();
    cgAddresses.set(a, [...(cgAddresses.get(a) ?? []), norm(c.symbol)]);
  }
  const bySymbolName = new Map();
  for (const c of cg) {
    const k = `${norm(c.symbol)}|${norm(c.name)}`;
    bySymbolName.set(k, [...(bySymbolName.get(k) ?? []), c.platforms.base.toLowerCase()]);
  }

  const results = cryptos.map((c) => {
    const addr = c.mainnetAddress?.toLowerCase();
    if (!addr) return { c, status: 'unverified' };
    if (c.cmcId === 1027 && addr === '0x4200000000000000000000000000000000000006') return { c, status: 'verified' }; // ETH -> WETH predeploy
    if (cgAddresses.get(addr)?.includes(norm(c.symbol))) return { c, status: 'verified' };
    const match = bySymbolName.get(`${norm(c.symbol)}|${norm(c.name)}`) ?? [];
    if (match.length === 1) return { c, status: 'corrected', to: match[0] };
    return { c, status: 'unverified' };
  });
  const count = (s) => results.filter((r) => r.status === s).length;
  log(`Base address check vs CoinGecko: ${count('verified')} verified, ${count('corrected')} corrected, ${count('unverified')} unverified`);
  return { results };
}
