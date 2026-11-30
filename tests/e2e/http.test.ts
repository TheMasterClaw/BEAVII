/**
 * Every page and every API route of the running app (TEST_BASE_URL, default http://localhost:3111), read paths and
 * every validation / auth failure. Real server, real chain, real services. Write flows are in onchain.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { BASE_URL, DEP, api } from '../helpers';

const FLAGSHIP = DEP.vault.address;
const STRANGER = ethers.Wallet.createRandom().address;

describe('server', () => {
  test(`is up at ${BASE_URL}`, async () => {
    const res = await fetch(BASE_URL).catch(() => null);
    expect(res?.status).toBe(200);
  });
});

describe('pages', () => {
  const pages = [
    '/',
    '/dashboard',
    '/dashboard/etfs',
    `/dashboard/etfs/${FLAGSHIP}`,
    '/dashboard/create',
    '/dashboard/stocks',
    '/dashboard/agents',
    '/dashboard/agent',
    '/dashboard/settings',
    '/verify',
    '/terms',
    '/privacy',
  ];
  for (const p of pages) {
    test(`GET ${p} renders`, async () => {
      const r = await api(p);
      expect(r.status).toBe(200);
      expect(String(r.headers.get('content-type'))).toContain('text/html');
      expect(r.body).toContain('</html>');
      expect(r.body).not.toContain('Application error');
      expect(r.body).not.toContain('Internal Server Error');
    });
  }
  test('unknown page is a 404', async () => {
    expect((await api('/definitely-not-a-page')).status).toBe(404);
  });
  test('/admin is a 404 while ADMIN_WALLETS / ADMIN_SECRET are unset', async () => {
    const r = await api('/admin');
    expect(process.env.ADMIN_WALLETS ? 200 : 404).toBe(r.status);
  });
  test('static icons are served', async () => {
    for (const p of ['/icon.png', '/apple-icon.png', '/favicon.ico', '/baevii-logo.png']) expect({ p, s: (await api(p)).status }).toEqual({ p, s: 200 });
  });
});

describe('GET /api/stocks', () => {
  test('full catalog, live and onchain prices, flagship vault', async () => {
    const r = await api('/api/stocks');
    expect(r.status).toBe(200);
    const b = r.body;
    expect(b.network.chainId).toBe(84532);
    expect(b.deployed && b.hasExchange).toBe(true);
    expect(b.tokensCreated).toBe(415);
    expect(b.stocks.length).toBe(415);
    expect(b.vault).toMatchObject({ address: FLAGSHIP, symbol: 'bMAG7' });
    const priced = b.stocks.filter((s: any) => s.livePrice > 0).length;
    expect(priced / 415).toBeGreaterThan(0.97);
    expect(b.stocks.every((s: any) => s.listed && s.onchainPrice > 0)).toBe(true);
    const basket = b.stocks.filter((s: any) => s.inBasket);
    expect(basket.map((s: any) => s.symbol).sort()).toEqual(DEP.basket.map((x) => x.symbol).sort());
    expect(b.user).toBeNull();
  });
  test('CoinMarketCap stats are attached for tracked tokens', async () => {
    const r = await api('/api/stocks');
    expect(r.body.stocks.filter((s: any) => s.market).length).toBeGreaterThan(0);
  });
  test('?address returns wallet balances; bad address is a 400', async () => {
    const r = await api(`/api/stocks?address=${DEP.deployer}`);
    expect(r.status).toBe(200);
    expect(r.body.user.address).toBe(DEP.deployer);
    expect(Number(r.body.user.cash)).toBeGreaterThanOrEqual(0);
    expect((await api('/api/stocks?address=0x123')).status).toBe(400);
  });
});

describe('ETFs', () => {
  test('GET /api/etfs lists the flagship with consistent numbers', async () => {
    const r = await api('/api/etfs');
    expect(r.status).toBe(200);
    expect(r.body.factory).toBe(DEP.factory.address);
    expect(r.body.protocolFeeBps).toBe(DEP.factory.protocolFeeBps);
    const f = r.body.etfs.find((e: any) => e.address === FLAGSHIP);
    expect(f).toMatchObject({ symbol: 'bMAG7', assetCount: 7 });
    expect(f.totalValueUsd).toBeGreaterThanOrEqual(0);
  });
  test('?manager filters; a stranger manages nothing; bad manager is a 400', async () => {
    expect((await api(`/api/etfs?manager=${STRANGER}`)).body.etfs).toEqual([]);
    expect((await api('/api/etfs?manager=nope')).status).toBe(400);
  });
  test('GET /api/etfs/:address detail with an account position', async () => {
    const r = await api(`/api/etfs/${FLAGSHIP}?account=${STRANGER}`);
    expect(r.status).toBe(200);
    expect(r.body.holdings.length).toBe(7);
    expect(r.body.account).toMatchObject({ address: STRANGER, shares: 0, isManager: false });
    expect(typeof r.body.paused).toBe('boolean');
  });
  test('detail: lowercase address works, non-ETF is a 404, bad input is a 400', async () => {
    expect((await api(`/api/etfs/${FLAGSHIP.toLowerCase()}`)).status).toBe(200);
    expect((await api(`/api/etfs/${STRANGER}`)).status).toBe(404);
    expect((await api(`/api/etfs/${DEP.cashToken.address}`)).status).toBe(404);
    expect((await api('/api/etfs/0xnope')).status).toBe(400);
    expect((await api(`/api/etfs/${FLAGSHIP}?account=bad`)).status).toBe(400);
  });
  test('GET /api/portfolio', async () => {
    expect((await api('/api/portfolio')).status).toBe(400);
    expect((await api('/api/portfolio?account=0x1')).status).toBe(400);
    const r = await api(`/api/portfolio?account=${STRANGER.toLowerCase()}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ deployed: true, account: STRANGER, cash: 0, positions: [], managed: [] });
  });
});

describe('NAV history', () => {
  test('validation', async () => {
    expect((await api('/api/nav-history')).status).toBe(400);
    expect((await api('/api/nav-history?etf=0x1')).status).toBe(400);
    const many = Array.from({ length: 11 }, () => `etf=${ethers.Wallet.createRandom().address}`).join('&');
    expect((await api(`/api/nav-history?${many}`)).status).toBe(400);
  });
  test('history is enabled and the flagship has points', async () => {
    const r = await api(`/api/nav-history?etf=${FLAGSHIP}&days=365`);
    expect(r.status).toBe(200);
    expect(r.body.enabled).toBe(true);
    expect(r.body.history[FLAGSHIP.toLowerCase()].length).toBeGreaterThan(0);
  });
});

describe('protocol agent', () => {
  test('GET /api/flow/agent reads the agent from chain', async () => {
    const r = await api('/api/flow/agent');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ configured: true, authorizedOnExchange: true });
    expect(r.body.balanceEth).toBeGreaterThan(0);
    expect(r.body.flagship.symbol).toBe('bMAG7');
    expect(r.body.flagship.stalestPriceSec).toBeLessThan(r.body.maxPriceAgeSec);
  });
  test('settings page agent address matches the key the server signs with', async () => {
    const r = await api('/api/flow/agent');
    const signer = new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY!).address;
    // deployment.agentWallet is what the UI shows as "the agent"; it must be the key that actually signs.
    expect({ shown: r.body.address, signer, authorizedOnFlagship: r.body.authorizedOnFlagship }).toEqual({ shown: signer, signer, authorizedOnFlagship: true });
  });
  test('GET /api/flow/portfolio', async () => {
    const r = await api('/api/flow/portfolio');
    expect(r.status).toBe(200);
    expect(r.body.data.tokens.length).toBe(7);
    expect(r.body.data.tokens.reduce((a: number, t: any) => a + t.weight, 0)).toBeCloseTo(100, 6);
  });
  test('rebalance and agent actions refuse missing or wrong secrets', async () => {
    const bad = { Authorization: 'Bearer wrong' };
    expect((await api('/api/flow/rebalance', { method: 'POST' })).status).toBe(401);
    expect((await api('/api/flow/rebalance', { method: 'POST', headers: bad })).status).toBe(401);
    expect((await api('/api/stocks/agent')).status).toBe(401);
    expect((await api('/api/stocks/agent', { method: 'POST', json: { action: 'sync-prices' } })).status).toBe(401);
    expect((await api('/api/stocks/agent', { method: 'POST', headers: bad, json: { action: 'rebalance' } })).status).toBe(401);
  });
  test('agent route validates the action with a valid secret', async () => {
    const auth = { Authorization: `Bearer ${process.env.STOCK_AGENT_SECRET}` };
    const r = await api('/api/stocks/agent', { method: 'POST', headers: auth, json: { action: 'nope' } });
    expect(r.status).toBe(400);
    const w = await api('/api/stocks/agent', { method: 'POST', headers: auth, json: { action: 'set-weights', weights: { NOPEc: 10000 } } });
    expect(w.status).toBe(400);
  });
});

describe('faucet validation (claims are tested in onchain.test.ts)', () => {
  test('bad address and unknown stock', async () => {
    expect((await api('/api/stocks/faucet', { method: 'POST', json: {} })).status).toBe(400);
    expect((await api('/api/stocks/faucet', { method: 'POST', json: { address: '0x1' } })).status).toBe(400);
    const r = await api('/api/stocks/faucet', { method: 'POST', json: { address: STRANGER, stock: 'NOPEc' } });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('unknown stock');
  });
});

describe('market data (CoinMarketCap)', () => {
  test('quotes for symbols', async () => {
    const r = await api('/api/market?symbols=eth,BTC,btc');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.quotes).sort()).toEqual(['BTC', 'ETH']);
    expect(r.body.quotes.BTC.price).toBeGreaterThan(1000);
  });
  test('listings snap to a fixed limit', async () => {
    const r = await api('/api/market?limit=7');
    expect(r.status).toBe(200);
    expect(r.body.listings.length).toBe(10);
  });
  test('symbol validation', async () => {
    expect((await api('/api/market?symbols=$$$')).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `S${i}`).join(',');
    expect((await api(`/api/market?symbols=${many}`)).status).toBe(400);
  });
  test('Base tokenized stocks with filters', async () => {
    const r = await api('/api/market/tokenized-stocks?issuer=Coinbase&active=1');
    expect(r.status).toBe(200);
    expect(r.body.count).toBe(r.body.tokens.length);
    expect(r.body.tokens.every((t: any) => t.issuer === 'Coinbase' && t.marketCap > 0)).toBe(true);
  });
});

describe('verify with X', () => {
  test('status: bad address 400; an unlinked wallet is unverified', async () => {
    expect((await api('/api/verify-x/status/abc')).status).toBe(400);
    const r = await api(`/api/verify-x/status/${STRANGER}`);
    expect({ status: r.status, body: r.body }).toEqual({ status: 200, body: { verified: false } });
  });
  test('start: 503 until X is configured, else 401 for an unsigned request', async () => {
    const r = await api('/api/verify-x/start', { method: 'POST', json: { address: STRANGER } });
    expect(r.status).toBe(process.env.X_CLIENT_ID ? 401 : 503);
  });
  test('start with a valid wallet signature returns the X authorize URL and a signed cookie (needs X config)', async () => {
    if (!process.env.X_CLIENT_ID) return console.warn('  skipped: X_CLIENT_ID not set');
    const w = ethers.Wallet.createRandom();
    const { xLinkMessage } = await import('@/lib/x-verification/message');
    const issuedAt = new Date().toISOString();
    const signature = await w.signMessage(xLinkMessage({ action: 'link', address: w.address, issuedAt }));
    const r = await api('/api/verify-x/start', { method: 'POST', json: { address: w.address, issuedAt, signature } });
    expect(r.status).toBe(200);
    expect(r.body.url).toStartWith('https://x.com/i/oauth2/authorize?');
    expect(r.headers.get('set-cookie')).toContain('HttpOnly');
  });
  test('callback without the pending cookie redirects back with an error', async () => {
    const r = await api('/api/verify-x/callback?code=abc&state=def');
    expect(r.status).toBe(307);
    const loc = new URL(r.headers.get('location')!);
    expect(loc.pathname).toBe('/verify');
    expect(loc.searchParams.get('x')).toBe('error');
  });
  test('callback with ?error=access_denied says the user cancelled', async () => {
    const r = await api('/api/verify-x/callback?error=access_denied');
    if (!process.env.X_CLIENT_ID) return expect(r.status).toBe(307);
    expect(new URL(r.headers.get('location')!).searchParams.get('message')).toContain('cancelled');
  });
  test('unlink: unsigned is a 401; a signed unlink of an unlinked wallet removes nothing', async () => {
    expect((await api('/api/verify-x/unlink', { method: 'POST', json: { address: STRANGER } })).status).toBe(401);
    const w = ethers.Wallet.createRandom();
    const { xLinkMessage } = await import('@/lib/x-verification/message');
    const issuedAt = new Date().toISOString();
    const signature = await w.signMessage(xLinkMessage({ action: 'unlink', address: w.address, issuedAt }));
    const r = await api('/api/verify-x/unlink', { method: 'POST', json: { address: w.address, issuedAt, signature } });
    expect({ status: r.status, body: r.body }).toEqual({ status: 200, body: { removed: false } });
    const replay = await api('/api/verify-x/unlink', { method: 'POST', json: { address: w.address, issuedAt, signature } });
    expect(replay.status).toBe(401);
  });
});

describe('agent gateway (unauthenticated surface)', () => {
  test('discovery lists every tool and endpoint', async () => {
    const r = await api('/api/agents/v1');
    expect(r.status).toBe(200);
    expect(r.body.agent).toBeNull();
    expect(r.body.endpoints.mcp).toBe(`${BASE_URL}/api/agents/v1/mcp`);
    expect(r.body.tools.length).toBe(r.body.functions.length);
    expect(r.body.tools.length).toBeGreaterThanOrEqual(10);
  });
  test('OpenAPI 3.1 has one POST path per tool', async () => {
    const [d, o] = await Promise.all([api('/api/agents/v1'), api('/api/agents/v1/openapi.json')]);
    expect(o.body.openapi).toBe('3.1.0');
    expect(Object.keys(o.body.paths).sort()).toEqual(d.body.tools.map((t: any) => `/api/agents/v1/tools/${t.name}`).sort());
    for (const p of Object.values<any>(o.body.paths)) expect(p.post.operationId).toBeTruthy();
  });
  test('MCP and tool calls need a key; MCP GET/DELETE are 405', async () => {
    const mcp = await api('/api/agents/v1/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get('www-authenticate')).toBe('Bearer');
    expect(mcp.body.error.code).toBe(-32001);
    const fake = { Authorization: `Bearer bva_0123456789abcdef_${'A'.repeat(43)}` };
    expect((await api('/api/agents/v1/mcp', { method: 'POST', headers: fake, json: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401);
    expect((await api('/api/agents/v1/tools/list_etfs', { method: 'POST', json: {} })).status).toBe(401);
    expect((await api('/api/agents/v1/mcp')).status).toBe(405);
    expect((await api('/api/agents/v1/mcp', { method: 'DELETE' })).status).toBe(405);
  });
  test('account management validation', async () => {
    expect((await api('/api/agents/v1/accounts')).status).toBe(400);
    expect((await api(`/api/agents/v1/accounts?owner=${STRANGER}`)).body).toEqual({ agents: [] });
    expect((await api('/api/agents/v1/accounts', { method: 'POST', json: { name: '' } })).status).toBe(400);
    expect((await api('/api/agents/v1/accounts', { method: 'POST', json: { name: 'x', maxTradeUsd: -1 } })).status).toBe(400);
    expect((await api('/api/agents/v1/accounts', { method: 'POST', json: { name: 'bad/name' } })).status).toBe(400);
    const unsigned = await api('/api/agents/v1/accounts', { method: 'POST', json: { name: 'x', owner: STRANGER, issuedAt: new Date().toISOString(), signature: '0x00' } });
    expect(unsigned.status).toBe(401);
    expect((await api('/api/agents/v1/accounts/0000000000000000')).status).toBe(404);
    expect((await api('/api/agents/v1/accounts/0000000000000000', { method: 'POST', json: { action: 'revoke' } })).status).toBe(404);
  });
});

describe('no route serves fabricated data', () => {
  test('POST /api/create does not report an ITF as created when nothing was created', async () => {
    const r = await api('/api/create', { method: 'POST', json: { name: 'Fake', riskProfile: 'low', initialAmount: '100' } });
    // A success here would be a lie: this route only pushes to an in-memory array, nothing onchain.
    expect(r.body?.success === true && r.status === 200).toBe(false);
  });
  test('GET /api/:etfId/portfolio does not invent a $10,055 portfolio when its backend is down', async () => {
    const r = await api('/api/some-etf/portfolio');
    expect(r.body?.data?.priceSource).not.toBe('fallback');
    expect(r.body?.data?.totalValueUSD).not.toBe(10055);
  });
});
