/**
 * Signed-message auth, OAuth state, API keys and agent wallets. Real ethers signatures, real HMACs, real file store
 * (in a temp dir). tests/setup.ts loads no env by default, so nothing touches the production database.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ethers } from 'ethers';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-unit-auth-'));
process.chdir(tmp); // FileStore writes .data/agents.json under cwd
process.env.AGENT_WALLET_SEED = 'ab'.repeat(32);
process.env.STOCK_AGENT_SECRET = 'agent-secret-for-tests-0123456789';
process.env.CRON_SECRET = 'cron-secret-for-tests-0123456789';

const { ownerMessage } = await import('@/lib/agent-accounts/owner-message');
const { verifyOwner, signedBy, OwnerAuthError } = await import('@/lib/agent-accounts/owner-auth');
const { xLinkMessage } = await import('@/lib/x-verification/message');
const { verifyWalletRequest, WalletAuthError } = await import('@/lib/x-verification/wallet-auth');
const oauth = await import('@/lib/x-verification/oauth');
const { newAgentKey, hashKey, authenticateAgent } = await import('@/lib/external-agents');
const { isAgentAuthorized } = await import('@/lib/stock-agent');
const { agentWallet } = await import('@/lib/agent-accounts/wallet');
const { agentStore } = await import('@/lib/agent-accounts/store');

beforeAll(() => {
  expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined(); // guard: unit tests must not hit the real DB
});

describe('ownerMessage', () => {
  const base = { action: 'create' as const, owner: '0xABCDEF0000000000000000000000000000000001', agent: 'bot', issuedAt: '2026-01-01T00:00:00.000Z' };

  test('is deterministic, lowercases the owner and pins the chain', () => {
    const m = ownerMessage({ ...base, details: { maxTradeUsd: 5 } });
    expect(m).toBe(
      [
        'BEAVII agent account',
        'Action: create',
        'Owner: 0xabcdef0000000000000000000000000000000001',
        'Agent: bot',
        'Details: {"maxTradeUsd":5}',
        'Chain: 84532',
        'Issued: 2026-01-01T00:00:00.000Z',
      ].join('\n'),
    );
  });

  test('sorts detail keys and drops undefined values, so client and server agree', () => {
    const a = ownerMessage({ ...base, details: { b: 1, a: 2, c: undefined } });
    const b = ownerMessage({ ...base, details: { a: 2, b: 1 } });
    expect(a).toBe(b);
    expect(a).toContain('Details: {"a":2,"b":1}');
    expect(ownerMessage(base)).toContain('Details: {}');
  });
});

describe('verifyOwner (real ECDSA signatures)', () => {
  const owner = ethers.Wallet.createRandom();
  const sign = async (p: { action: 'create' | 'revoke'; agent: string; details?: Record<string, unknown>; issuedAt: string }, w = owner) =>
    w.signMessage(ownerMessage({ ...p, owner: owner.address }));

  test('accepts a fresh signature once, then rejects the replay', async () => {
    const issuedAt = new Date().toISOString();
    const p = { action: 'create' as const, agent: 'bot-1', details: { maxTradeUsd: null }, issuedAt };
    const signature = await sign(p);
    await verifyOwner({ ...p, owner: owner.address, signature });
    await expect(verifyOwner({ ...p, owner: owner.address, signature })).rejects.toThrow('signature already used');
  });

  test('re-encoded copies of a used signature are replays too (EIP-2098 compact, v=0/1)', async () => {
    const p = { action: 'revoke' as const, agent: 'bot-2', issuedAt: new Date().toISOString() };
    const signature = await sign(p);
    const s = ethers.Signature.from(signature);
    const variants = [s.compactSerialized, signature.slice(0, 130) + (s.v === 27 ? '00' : '01')];
    for (const v of variants) expect(ethers.verifyMessage(ownerMessage({ ...p, owner: owner.address }), v)).toBe(owner.address); // all valid
    await verifyOwner({ ...p, owner: owner.address, signature });
    for (const v of variants) await expect(verifyOwner({ ...p, owner: owner.address, signature: v })).rejects.toThrow('signature already used');
  });

  test('rejects a signature from another wallet', async () => {
    const issuedAt = new Date().toISOString();
    const p = { action: 'revoke' as const, agent: 'x', issuedAt };
    const signature = await sign(p, ethers.Wallet.createRandom());
    await expect(verifyOwner({ ...p, owner: owner.address, signature })).rejects.toThrow('signature does not match owner');
  });

  test('rejects a signature whose message was altered (different details)', async () => {
    const issuedAt = new Date().toISOString();
    const signature = await sign({ action: 'create', agent: 'a', details: { maxTradeUsd: 10 }, issuedAt });
    await expect(
      verifyOwner({ action: 'create', agent: 'a', details: { maxTradeUsd: 10_000 }, issuedAt, owner: owner.address, signature }),
    ).rejects.toThrow('signature does not match owner');
  });

  test('rejects expired, future-dated and malformed requests', async () => {
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    for (const issuedAt of [old, future, 'not a date']) {
      const signature = await sign({ action: 'create', agent: 'a', issuedAt });
      await expect(verifyOwner({ action: 'create', agent: 'a', issuedAt, owner: owner.address, signature })).rejects.toThrow('expired');
    }
    await expect(verifyOwner({ action: 'create', agent: 'a', issuedAt: new Date().toISOString(), owner: 'nope', signature: '0x' })).rejects.toBeInstanceOf(OwnerAuthError);
    await expect(verifyOwner({ action: 'create', agent: 'a', issuedAt: new Date().toISOString(), owner: owner.address, signature: 'abc' })).rejects.toThrow('signature required');
  });

  test('signedBy: false for garbage signatures and for EOAs that did not sign', async () => {
    expect(await signedBy(owner.address, 'hello', '0x1234')).toBe(false);
    const other = ethers.Wallet.createRandom();
    expect(await signedBy(owner.address, 'hello', await other.signMessage('hello'))).toBe(false); // getCode on Base Sepolia = 0x
    expect(await signedBy(owner.address, 'hello', await owner.signMessage('hello'))).toBe(true);
  });
});

describe('X link wallet auth', () => {
  const w = ethers.Wallet.createRandom();

  test('message text', () => {
    expect(xLinkMessage({ action: 'link', address: w.address, issuedAt: 'T' })).toBe(
      `BEAVII: link my X account to this wallet\nWallet: ${w.address.toLowerCase()}\nChain: 84532\nIssued: T`,
    );
    expect(xLinkMessage({ action: 'unlink', address: w.address, issuedAt: 'T' })).toStartWith('BEAVII: remove the X account');
  });

  test('verifies, returns the lowercase address and blocks replay', async () => {
    const issuedAt = new Date().toISOString();
    const signature = await w.signMessage(xLinkMessage({ action: 'link', address: w.address, issuedAt }));
    expect(await verifyWalletRequest('link', { address: w.address, issuedAt, signature })).toBe(w.address.toLowerCase());
    await expect(verifyWalletRequest('link', { address: w.address, issuedAt, signature })).rejects.toThrow('already used');
    const compact = ethers.Signature.from(signature).compactSerialized;
    await expect(verifyWalletRequest('link', { address: w.address, issuedAt, signature: compact })).rejects.toThrow('already used');
  });

  test('a link signature cannot be used to unlink', async () => {
    const issuedAt = new Date().toISOString();
    const signature = await w.signMessage(xLinkMessage({ action: 'link', address: w.address, issuedAt }));
    await expect(verifyWalletRequest('unlink', { address: w.address, issuedAt, signature })).rejects.toBeInstanceOf(WalletAuthError);
  });

  test('input validation', async () => {
    await expect(verifyWalletRequest('link', {})).rejects.toThrow('valid wallet address required');
    await expect(verifyWalletRequest('link', { address: w.address })).rejects.toThrow('wallet signature required');
    await expect(verifyWalletRequest('link', { address: w.address, signature: '0x00', issuedAt: 5 })).rejects.toThrow('expired');
  });
});

describe('X OAuth helpers', () => {
  test('xConfig refuses to run without a client id and a 32+ char secret', () => {
    delete process.env.X_CLIENT_ID;
    expect(() => oauth.xConfig('http://localhost')).toThrow(oauth.XConfigError);
    process.env.X_CLIENT_ID = 'cid';
    process.env.X_VERIFY_SECRET = 'short';
    expect(() => oauth.xConfig('http://localhost')).toThrow(oauth.XConfigError);
    process.env.X_VERIFY_SECRET = 's'.repeat(32);
    const cfg = oauth.xConfig('https://app.example');
    expect(cfg.redirectUri).toBe('https://app.example/api/verify-x/callback');
    expect(cfg.clientSecret).toBeUndefined();
  });

  test('PKCE challenge is base64url(sha256(verifier))', () => {
    const { verifier, challenge, state } = oauth.newPkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
    expect(state.length).toBeGreaterThanOrEqual(22);
  });

  test('authorize URL carries every PKCE parameter and encodes scope spaces as %20', () => {
    const cfg = oauth.xConfig('https://app.example');
    const url = new URL(oauth.authorizeUrl(cfg, 'st', 'ch'));
    expect(url.origin + url.pathname).toBe('https://x.com/i/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'cid',
      redirect_uri: 'https://app.example/api/verify-x/callback',
      scope: 'users.read tweet.read',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
    });
    expect(oauth.authorizeUrl(cfg, 'st', 'ch')).toContain('scope=users.read%20tweet.read');
  });

  test('pending cookie round-trips and rejects tampering, wrong secret and expiry', () => {
    const secret = 'k'.repeat(32);
    const p = { state: 's', verifier: 'v', address: '0xabc', exp: Date.now() + 60_000 };
    const sealed = oauth.sealPending(secret, p);
    expect(oauth.openPending(secret, sealed)).toEqual(p);
    expect(oauth.openPending('z'.repeat(32), sealed)).toBeNull();
    const [body, sig] = sealed.split('.');
    const forged = Buffer.from(JSON.stringify({ ...p, address: '0xevil' })).toString('base64url');
    expect(oauth.openPending(secret, `${forged}.${sig}`)).toBeNull();
    expect(oauth.openPending(secret, `${body}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`)).toBeNull();
    expect(oauth.openPending(secret, oauth.sealPending(secret, { ...p, exp: Date.now() - 1 }))).toBeNull();
    expect(oauth.openPending(secret, undefined)).toBeNull();
    expect(oauth.openPending(secret, 'garbage')).toBeNull();
  });
});

describe('agent API keys', () => {
  test('format, prefix and hash', () => {
    const { key, hash, prefix } = newAgentKey('0123456789abcdef');
    expect(key).toMatch(/^bva_0123456789abcdef_[A-Za-z0-9_-]{43}$/);
    expect(prefix).toBe(key.slice(0, 26));
    expect(hash).toBe(createHash('sha256').update(key).digest('hex'));
    expect(hashKey(key)).toBe(hash);
    expect(newAgentKey('0123456789abcdef').key).not.toBe(key);
  });

  test('authenticateAgent: valid key works; wrong, revoked and malformed keys do not', async () => {
    const id = 'feedfacecafebeef';
    const { key, hash, prefix } = newAgentKey(id);
    const rec = { id, owner: '0x0000000000000000000000000000000000000001', name: 't', address: agentWallet(id).address, keyHash: hash, keyPrefix: prefix, limits: { maxTradeUsd: null }, createdAt: Date.now(), revokedAt: null };
    await agentStore().save(rec);
    const req = (h: Record<string, string>) => new Request('http://x', { headers: h });

    expect((await authenticateAgent(req({ Authorization: `Bearer ${key}` })))?.rec.id).toBe(id);
    expect((await authenticateAgent(req({ 'X-API-Key': key })))?.rec.id).toBe(id);
    expect(await authenticateAgent(req({ Authorization: `Bearer ${newAgentKey(id).key}` }))).toBeNull(); // same id, other secret
    expect(await authenticateAgent(req({ Authorization: 'Bearer nope' }))).toBeNull();
    expect(await authenticateAgent(req({}))).toBeNull();

    await agentStore().save({ ...rec, keyHash: '', revokedAt: Date.now() });
    expect(await authenticateAgent(req({ Authorization: `Bearer ${key}` }))).toBeNull();
  });
});

describe('isAgentAuthorized', () => {
  const req = (auth?: string) => new Request('http://x', { headers: auth ? { authorization: auth } : {} });
  test('accepts either secret as a Bearer token, nothing else', () => {
    expect(isAgentAuthorized(req(`Bearer ${process.env.STOCK_AGENT_SECRET}`))).toBe(true);
    expect(isAgentAuthorized(req(`Bearer ${process.env.CRON_SECRET}`))).toBe(true);
    expect(isAgentAuthorized(req(process.env.STOCK_AGENT_SECRET))).toBe(false);
    expect(isAgentAuthorized(req(`Bearer ${process.env.STOCK_AGENT_SECRET}x`))).toBe(false);
    expect(isAgentAuthorized(req('Bearer '))).toBe(false);
    expect(isAgentAuthorized(req())).toBe(false);
  });
  test('an unset secret never matches an empty bearer', () => {
    const saved = process.env.CRON_SECRET;
    delete process.env.CRON_SECRET;
    expect(isAgentAuthorized(req('Bearer undefined'))).toBe(false);
    expect(isAgentAuthorized(req('Bearer '))).toBe(false);
    process.env.CRON_SECRET = saved;
  });
});

describe('agent wallets', () => {
  test('derived deterministically per agent id from the seed', () => {
    const a = agentWallet('aaaaaaaaaaaaaaaa');
    expect(agentWallet('aaaaaaaaaaaaaaaa').address).toBe(a.address);
    expect(agentWallet('bbbbbbbbbbbbbbbb').address).not.toBe(a.address);
    const pk = '0x' + require('node:crypto').createHmac('sha256', Buffer.from('ab'.repeat(32), 'hex')).update('beavii-agent-wallet:v1:aaaaaaaaaaaaaaaa').digest('hex');
    expect(a.address).toBe(new ethers.Wallet(pk).address);
  });
  test('refuses a missing or short seed', () => {
    const saved = process.env.AGENT_WALLET_SEED;
    process.env.AGENT_WALLET_SEED = 'abcd';
    expect(() => agentWallet('x')).toThrow('AGENT_WALLET_SEED');
    process.env.AGENT_WALLET_SEED = saved;
  });
});
