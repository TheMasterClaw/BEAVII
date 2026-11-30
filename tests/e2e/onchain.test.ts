/**
 * Full write lifecycle with REAL Base Sepolia transactions, through the running app where the app is the path users
 * take. A fresh owner wallet is funded with a little ETH from DEPLOYER_PRIVATE_KEY, then:
 *   faucet -> price sync -> create an ITF -> cash + in-kind deposits -> fees -> manager weights + rebalance ->
 *   pause / in-kind exit -> cash redeem -> agent account over REST + MCP (buy/sell with own and owner funds,
 *   limits, rebalance authorization, withdraw, rate limits, rotate, revoke).
 * Cleanup redeems the wallet's shares, pauses the test ITF, returns leftover ETH to the deployer and deletes the
 * test agent's row from the database. The test ITF itself stays on the factory (contracts have no delete).
 *
 * Costs a few thousandths of testnet ETH per run. Set TEST_ONCHAIN=0 to skip.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import FactoryJSON from '../../src/lib/abis/ETFFactory.json';
import VaultJSON from '../../src/lib/abis/StockBasketVault.json';
import ExchangeJSON from '../../src/lib/abis/StockExchange.json';
import { ARTIFACTS, DEP, api, retry, rpc, sleep } from '../helpers';

const { ownerMessage } = await import('@/lib/agent-accounts/owner-message');
const { findStock } = await import('@/config/base-sepolia');
// Same gas padding the app applies to every write (server signers and the browser wallet hook).
const { PaddedGasWallet } = await import('@/lib/stock-vault');

const RUN = process.env.TEST_ONCHAIN !== '0';
const d = RUN ? describe : describe.skip;

const B20 = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)',
  'function decimals() view returns (uint8)',
];
const AAPL = findStock('AAPLc')!;
const MSFT = findStock('MSFTc')!;
const NVDA = findStock('NVDAc')!;
const CASH = DEP.cashToken.address;
const usdc = (n: number | string) => ethers.parseUnits(String(n), 6);

const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY!, rpc());
const owner = new PaddedGasWallet(ethers.Wallet.createRandom().privateKey, rpc());
const stranger = ethers.Wallet.createRandom().connect(rpc()); // never funded: only eth_call
const factory = new ethers.Contract(DEP.factory.address, FactoryJSON.abi, owner);
const cash = new ethers.Contract(CASH, B20, owner);
let vault: ethers.Contract;
let etfAddr = '';
let agent: { id: string; address: string } = { id: '', address: '' };
let apiKey = '';

async function send(p: Promise<ethers.ContractTransactionResponse | ethers.TransactionResponse>) {
  const tx = await p;
  const r = await tx.wait();
  expect(r?.status).toBe(1);
  return r!;
}

const errorIface = new ethers.Interface([
  ...VaultJSON.abi.filter((x: any) => x.type === 'error'),
  ...ExchangeJSON.abi.filter((x: any) => x.type === 'error'),
  ...FactoryJSON.abi.filter((x: any) => x.type === 'error'),
].filter((x: any, i: number, a: any[]) => a.findIndex((y: any) => y.name === x.name) === i));

/** Expect a revert with a named custom error, decoded against every platform ABI (errors bubble up from clones). */
async function expectRevert(p: Promise<unknown>, name: string) {
  try {
    await p;
  } catch (e) {
    const err = e as { revert?: { name?: string }; data?: string; shortMessage?: string };
    let got = err.revert?.name;
    if (!got && err.data && err.data !== '0x') got = errorIface.parseError(err.data)?.name;
    expect(got ?? err.shortMessage).toBe(name);
    return;
  }
  throw new Error(`expected revert ${name}, but the call succeeded`);
}

/** Status check that prints the response body when it does not match. */
function expectStatus(r: { status: number; body: any }, status: number) {
  expect({ status: r.status, body: r.status === status ? 'ok' : r.body }).toEqual({ status, body: 'ok' });
}

const signed = async (action: 'create' | 'revoke' | 'rotate' | 'limits' | 'withdraw', agentField: string, details?: Record<string, unknown>) => {
  const issuedAt = new Date().toISOString();
  const signature = await owner.signMessage(ownerMessage({ action, owner: owner.address, agent: agentField, details, issuedAt }));
  return { issuedAt, signature };
};

/** Call an agent tool over REST, honouring 429 Retry-After like a well-behaved client. */
async function tool(name: string, args: Record<string, unknown> = {}, key = apiKey) {
  for (let i = 0; i < 4; i++) {
    const r = await api(`/api/agents/v1/tools/${name}`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, json: args });
    if (r.status !== 429 || !r.headers.get('retry-after')) return r;
    await sleep((Number(r.headers.get('retry-after')) + 1) * 1000);
  }
  throw new Error(`${name}: still rate limited`);
}

const mcp = (body: unknown, key = apiKey) => api('/api/agents/v1/mcp', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, json: body });
const shares = (a: string) => vault.balanceOf(a) as Promise<bigint>;

d('onchain lifecycle (real Base Sepolia transactions)', () => {
  beforeAll(async () => {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    // Keep the throwaway key so a crashed run's funds can be recovered.
    fs.writeFileSync(path.join(ARTIFACTS, `owner-${Date.now()}.json`), JSON.stringify({ address: owner.address, privateKey: owner.privateKey }), { mode: 0o600 });
    const bal = await rpc().getBalance(deployer.address);
    expect(bal).toBeGreaterThan(ethers.parseEther('0.01'));
    await send(deployer.sendTransaction({ to: owner.address, value: ethers.parseEther('0.002') }));
  });

  afterAll(async () => {
    const log = (m: string, e: unknown) => console.warn(`  cleanup: ${m}: ${(e as Error).message}`);
    if (vault) {
      const mine = await shares(owner.address).catch(() => 0n);
      if (mine > 0n) await send(vault.withdraw(mine, CASH, 0)).catch((e) => log('redeem', e));
      if (!(await vault.paused().catch(() => true))) await send(vault.emergencyPause()).catch((e) => log('pause', e));
      await send(vault.setDescription('Automated end-to-end test fund (paused). Not for use.')).catch((e) => log('describe', e));
    }
    if (agent.id) {
      const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (url && key) {
        const res = await fetch(`${url}/rest/v1/agent_accounts?id=eq.${agent.id}`, { method: 'DELETE', headers: { apikey: key, Authorization: `Bearer ${key}` } });
        if (!res.ok) console.warn(`  cleanup: delete agent row: ${res.status}`);
      }
    }
    const left = await rpc().getBalance(owner.address);
    const fee = (await rpc().getFeeData()).gasPrice ?? 0n;
    const reserve = fee * 21_000n * 3n + ethers.parseEther('0.00002'); // + Base L1 data fee
    if (left > reserve) await send(owner.sendTransaction({ to: deployer.address, value: left - reserve, gasLimit: 21_000n })).catch((e) => log('return ETH', e));
    if (etfAddr) fs.appendFileSync(path.join(ARTIFACTS, 'test-etfs.txt'), `${new Date().toISOString()} ${etfAddr}\n`);
  }, 180_000);

  // ------------------------------------------------------------------ faucet + prices
  test('faucet mints 1,000 tUSDC and ~$250 of AAPLc to a new wallet, then enforces the cooldown', async () => {
    const r = await api('/api/stocks/faucet', { method: 'POST', json: { address: owner.address, stock: 'AAPLc' } });
    expectStatus(r, 200);
    expect(r.body).toMatchObject({ ok: true, cash: 1000, stock: 'AAPLc' });
    expect(r.body.txHashes.length).toBe(2);
    expect(await cash.balanceOf(owner.address)).toBe(usdc(1000));
    const aapl = new ethers.Contract(AAPL.address, B20, rpc());
    const units = Number(ethers.formatUnits(await aapl.balanceOf(owner.address), AAPL.decimals));
    const price = Number(ethers.formatUnits(await new ethers.Contract(DEP.exchange.address, ['function price(address) view returns (uint256)'], rpc()).price(AAPL.address), 8));
    expect(units * price).toBeGreaterThan(250 * 0.75); // live vs onchain price may differ a little
    expect(units * price).toBeLessThan(250 * 1.25);
    const again = await api('/api/stocks/faucet', { method: 'POST', json: { address: owner.address } });
    expect(again.status).toBe(429);
    expect(again.body.retryAt).toBeTruthy();
  }, 120_000);

  test('price sync pushes every listed stock onchain (agent secret)', async () => {
    const before = Math.floor(Date.now() / 1000);
    const r = await api('/api/stocks/agent', { method: 'POST', headers: { Authorization: `Bearer ${process.env.STOCK_AGENT_SECRET}` }, json: { action: 'sync-prices' } });
    expectStatus(r, 200);
    expect(r.body.ok).toBe(true);
    expect(r.body.updated + r.body.heldBack.length).toBeGreaterThan(400);
    expect(r.body.txHashes.length).toBe(Math.ceil(r.body.updated / 100));
    if (r.body.heldBack.length) console.warn(`  held back (>25% move): ${r.body.heldBack.join(', ')}`);
    const ex = new ethers.Contract(DEP.exchange.address, ['function priceUpdatedAt(address) view returns (uint256)'], rpc());
    expect(Number(await ex.priceUpdatedAt(AAPL.address))).toBeGreaterThanOrEqual(before - 30);
  }, 180_000);

  // ------------------------------------------------------------------ create
  test('factory rejects invalid ITFs', async () => {
    const base = {
      name: 'x',
      symbol: 'X',
      description: '',
      feeRecipient: ethers.ZeroAddress,
      tokens: [AAPL.address, MSFT.address],
      weights: [5000, 5000],
      fees: { managementFeeBps: 0, entryFeeBps: 0, exitFeeBps: 0 },
    };
    await expectRevert(factory.createETF.staticCall({ ...base, weights: [5000, 4999] }), 'BadWeights');
    await expectRevert(factory.createETF.staticCall({ ...base, fees: { managementFeeBps: 501, entryFeeBps: 0, exitFeeBps: 0 } }), 'FeeTooHigh');
    await expectRevert(factory.createETF.staticCall({ ...base, fees: { managementFeeBps: 0, entryFeeBps: 101, exitFeeBps: 0 } }), 'FeeTooHigh');
    await expectRevert(factory.createETF.staticCall({ ...base, name: '' }), 'BadName');
    await expectRevert(factory.createETF.staticCall({ ...base, symbol: 'THIRTEENCHARS' }), 'BadName');
    await expectRevert(factory.createETF.staticCall({ ...base, tokens: [], weights: [] }), 'TooManyAssets');
    const many = (await import('@/config/base-sepolia')).STOCKS.slice(0, 21);
    await expectRevert(factory.createETF.staticCall({ ...base, tokens: many.map((s) => s.address), weights: many.map(() => 476) }), 'TooManyAssets');
    await expectRevert(factory.createETF.staticCall({ ...base, tokens: [AAPL.address, AAPL.address] }), 'AssetExists');
    await expectRevert(factory.createETF.staticCall({ ...base, tokens: [AAPL.address, CASH] }), 'UnsupportedToken');
    await expectRevert(factory.createETF.staticCall({ ...base, tokens: [AAPL.address, stranger.address] }), 'UnsupportedToken');
    await expectRevert(factory.createETFFor.staticCall(base, owner.address), 'OwnableUnauthorizedAccount');
  });

  test('anyone can create an ITF; the creator is manager and fee recipient', async () => {
    const r = await send(
      factory.createETF({
        name: `E2E test ${new Date().toISOString().slice(0, 16)}`,
        symbol: 'tE2E',
        description: 'Automated end-to-end test fund. Not for use.',
        feeRecipient: ethers.ZeroAddress,
        tokens: [AAPL.address, MSFT.address, NVDA.address],
        weights: [5000, 3000, 2000],
        fees: { managementFeeBps: 100, entryFeeBps: 50, exitFeeBps: 50 },
      }),
    );
    const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'ETFCreated');
    etfAddr = ev!.args.vault;
    vault = new ethers.Contract(etfAddr, VaultJSON.abi, owner);
    expect(ev!.args.manager).toBe(owner.address);
    expect(await vault.owner()).toBe(owner.address);
    expect(await vault.feeRecipient()).toBe(owner.address);
    expect(await factory.isVault(etfAddr)).toBe(true);
    expect((await factory.etfsOf(owner.address))).toEqual([etfAddr]);
    const agentKey = new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY!).address;
    expect(await vault.authorizedAgents(await factory.defaultAgent())).toBe(true);
    expect([agentKey, DEP.deployer]).toContain(await factory.defaultAgent());
    await expectRevert(vault.initialize.staticCall({ name: 'a', symbol: 'a', description: '', exchange: DEP.exchange.address, manager: owner.address, feeRecipient: owner.address, agent: owner.address, tokens: [AAPL.address], weights: [10000], fees: { managementFeeBps: 0, entryFeeBps: 0, exitFeeBps: 0 } }), 'AlreadyInitialized');
  }, 120_000);

  test('the app lists the new ITF and shows the creator as its manager', async () => {
    // /api/etfs is served from a ~30s cache (src/lib/etf-cache.ts), so a wallet-created ITF can take that long to show.
    let list = await api(`/api/etfs?manager=${owner.address}`);
    for (let i = 0; i < 15 && !list.body.etfs?.length; i++) {
      await sleep(3_000);
      list = await api(`/api/etfs?manager=${owner.address}`);
    }
    expect(list.body.etfs[0]).toMatchObject({ address: etfAddr, symbol: 'tE2E', manager: owner.address, assetCount: 3, fees: { managementFeeBps: 100, entryFeeBps: 50, exitFeeBps: 50 } });
    let all = await api('/api/etfs');
    for (let i = 0; i < 15 && all.body.etfs[0]?.address !== etfAddr; i++) {
      await sleep(3_000);
      all = await api('/api/etfs');
    }
    expect(all.body.etfs[0].address).toBe(etfAddr); // newest first
    const p = await api(`/api/portfolio?account=${owner.address}`);
    expect(p.body.managed.map((e: any) => e.address)).toEqual([etfAddr]);
    expect(p.body.cash).toBe(1000);
    const page = await api(`/dashboard/etfs/${etfAddr}`);
    expectStatus(page, 200);
  }, 120_000);

  // ------------------------------------------------------------------ deposits
  test('first cash deposit buys the basket at NAV; dead shares, entry fee and protocol cut are exact', async () => {
    await send(cash.approve(etfAddr, ethers.MaxUint256));
    const treasury = await factory.treasury();
    const tBefore = await shares(treasury);
    await send(vault.depositWithMin(CASH, usdc(100), 0));

    const gross = ethers.parseEther('100') - 1_000_000_000n;
    const fee = (gross * 50n) / 10_000n;
    const protocol = (fee * BigInt(DEP.factory.protocolFeeBps)) / 10_000n;
    expect(await shares('0x000000000000000000000000000000000000dEaD')).toBe(1_000_000_000n);
    expect(await shares(owner.address)).toBe(gross - fee + (fee - protocol)); // depositor + manager fee (same wallet)
    expect((await shares(treasury)) - tBefore).toBe(protocol);
    expect(await cash.balanceOf(owner.address)).toBe(usdc(900));

    const tv = Number(ethers.formatEther(await vault.getTotalValue()));
    expect(tv).toBeGreaterThan(99.99);
    expect(tv).toBeLessThanOrEqual(100);
    const r = await api(`/api/etfs/${etfAddr}?account=${owner.address}`);
    expect(r.body.holdings.map((h: any) => h.targetWeightBps)).toEqual([5000, 3000, 2000]);
    for (const h of r.body.holdings) expect(Math.abs(h.actualWeightBps - h.targetWeightBps)).toBeLessThanOrEqual(2);
    expect(r.body.account.isManager).toBe(true);
    expect(r.body.managerFeesUsd).toBeGreaterThan(0);
  }, 120_000);

  test('deposit guards: zero amount, slippage, unsupported token', async () => {
    await expectRevert(vault.depositWithMin.staticCall(CASH, 0, 0), 'ZeroAmount');
    await expectRevert(vault.depositWithMin.staticCall(CASH, usdc(1), ethers.parseEther('5')), 'Slippage');
    await expectRevert(vault.deposit.staticCall(findStock('TSLAc')!.address, 1000), 'UnsupportedToken');
  });

  test('in-kind deposit of a basket stock mints shares at NAV', async () => {
    const aapl = new ethers.Contract(AAPL.address, B20, owner);
    const amt = (await aapl.balanceOf(owner.address)) / 2n;
    await send(aapl.approve(etfAddr, amt));
    const [tvBefore, supply, mine] = await Promise.all([vault.getTotalValue(), vault.totalSupply(), shares(owner.address)]);
    const price = await new ethers.Contract(DEP.exchange.address, ['function price(address) view returns (uint256)'], rpc()).price(AAPL.address);
    const valueUsd = (amt * price * 10n ** 10n) / 10n ** BigInt(AAPL.decimals);
    await send(vault.deposit(AAPL.address, amt));
    const gross = (valueUsd * supply) / tvBefore;
    const fee = (gross * 50n) / 10_000n;
    const protocol = (fee * BigInt(DEP.factory.protocolFeeBps)) / 10_000n;
    const got = (await shares(owner.address)) - mine;
    const want = gross - fee + (fee - protocol);
    // management fee accrues a few seconds' worth of shares to the manager (same wallet): allow 1 ppm
    expect(Number(got - want) / Number(want)).toBeGreaterThanOrEqual(0);
    expect(Number(got - want) / Number(want)).toBeLessThan(1e-6);
  }, 120_000);

  // ------------------------------------------------------------------ manager
  test('manager rebalances an overweight basket back to target', async () => {
    const before = await api(`/api/etfs/${etfAddr}?account=${owner.address}`);
    expect(before.body.holdings[0].actualWeightBps).toBeGreaterThan(5500); // AAPL overweight after the in-kind deposit
    await send(vault.rebalance());
    const after = await api(`/api/etfs/${etfAddr}?account=${owner.address}`);
    for (const h of after.body.holdings) expect(Math.abs(h.actualWeightBps - h.targetWeightBps)).toBeLessThanOrEqual(2);
    expect(after.body.totalValueUsd).toBeCloseTo(before.body.totalValueUsd, 1); // rebalancing at NAV keeps value
    expect(after.body.lastRebalance).toBeGreaterThan(0);
  }, 120_000);

  test('manager changes weights; invalid weight sets and unknown assets revert', async () => {
    await expectRevert(vault.setWeights.staticCall([AAPL.address, MSFT.address, NVDA.address], [3400, 3300, 3200]), 'BadWeights');
    await expectRevert(vault.setWeights.staticCall([findStock('TSLAc')!.address], [10000]), 'UnknownAsset');
    await expectRevert(vault.setWeights.staticCall([AAPL.address], [1]), 'BadWeights'); // others keep 5000 bps
    await expectRevert(vault.setWeights.staticCall([AAPL.address, MSFT.address], [10000]), 'LengthMismatch');
    await send(vault.setWeights([AAPL.address, MSFT.address, NVDA.address], [3400, 3300, 3300]));
    await send(vault.rebalance());
    const r = await api(`/api/etfs/${etfAddr}?account=${owner.address}`);
    expect(r.body.holdings.map((h: any) => h.targetWeightBps)).toEqual([3400, 3300, 3300]);
    for (const h of r.body.holdings) expect(Math.abs(h.actualWeightBps - h.targetWeightBps)).toBeLessThanOrEqual(2);
  }, 120_000);

  test('only the manager (or an authorized agent / guardian) can manage', async () => {
    const asStranger = vault.connect(stranger) as ethers.Contract;
    await expectRevert(asStranger.setWeights.staticCall([AAPL.address], [10000]), 'OwnableUnauthorizedAccount');
    await expectRevert(asStranger.setFees.staticCall({ managementFeeBps: 0, entryFeeBps: 0, exitFeeBps: 0 }), 'OwnableUnauthorizedAccount');
    await expectRevert(asStranger.rebalance.staticCall(), 'NotAgent');
    await expectRevert(asStranger.emergencyPause.staticCall(), 'NotGuardian');
    await expectRevert(asStranger.setAgentAuthorization.staticCall(stranger.address, true), 'OwnableUnauthorizedAccount');
    const ex = new ethers.Contract(DEP.exchange.address, ExchangeJSON.abi, stranger);
    await expectRevert(ex.mint.staticCall(CASH, stranger.address, 1), 'NotVault');
    await expectRevert(ex.setPrices.staticCall([AAPL.address], [1]), 'NotAgent');
    await expectRevert(ex.registerVault.staticCall(stranger.address), 'NotFactory');
  });

  test('fee cuts apply at once; fee increases wait 3 days', async () => {
    await send(vault.setFees({ managementFeeBps: 50, entryFeeBps: 25, exitFeeBps: 25 }));
    expect((await vault.fees()).map(Number)).toEqual([50, 25, 25]);
    expect(await vault.pendingFeesEta()).toBe(0n);

    const r = await send(vault.setFees({ managementFeeBps: 200, entryFeeBps: 25, exitFeeBps: 25 }));
    const ts = (await rpc().getBlock(r.blockNumber))!.timestamp;
    expect(Number(await vault.pendingFeesEta())).toBe(ts + 3 * 86_400);
    expect((await vault.fees()).map(Number)).toEqual([50, 25, 25]);
    await expectRevert(vault.applyPendingFees.staticCall(), 'FeesNotReady');
    const detail = await api(`/api/etfs/${etfAddr}?account=${owner.address}`);
    expect(detail.body.pendingFees).toEqual({ managementFeeBps: 200, entryFeeBps: 25, exitFeeBps: 25 });
    expect(detail.body.pendingFeesEta).toBe(ts + 3 * 86_400);

    await send(vault.setFees({ managementFeeBps: 50, entryFeeBps: 25, exitFeeBps: 25 })); // not an increase: clears the queue
    expect(await vault.pendingFeesEta()).toBe(0n);
    await expectRevert(vault.setFees.staticCall({ managementFeeBps: 501, entryFeeBps: 0, exitFeeBps: 0 }), 'FeeTooHigh');
  }, 120_000);

  test('pause stops deposits, cash exits and rebalancing, but in-kind exit still works', async () => {
    await send(vault.emergencyPause());
    expect((await api(`/api/etfs/${etfAddr}?account=${owner.address}`)).body.paused).toBe(true);
    await expectRevert(vault.depositWithMin.staticCall(CASH, usdc(1), 0), 'EnforcedPause');
    await expectRevert(vault.withdraw.staticCall(ethers.parseEther('1'), CASH, 0), 'EnforcedPause');
    await expectRevert(vault.rebalance.staticCall(), 'EnforcedPause');

    const tokens = [AAPL, MSFT, NVDA].map((s) => new ethers.Contract(s.address, B20, rpc()));
    const before = await Promise.all(tokens.map((t) => t.balanceOf(owner.address)));
    await send(vault.withdraw(ethers.parseEther('5'), ethers.ZeroAddress, 0));
    const after = await Promise.all(tokens.map((t) => t.balanceOf(owner.address)));
    after.forEach((b, i) => expect(b).toBeGreaterThan(before[i]));

    await expectRevert(vault.withdraw.staticCall(ethers.parseEther('1'), findStock('TSLAc')!.address, 0), 'EnforcedPause');
    await send(vault.emergencyUnpause());
    await expectRevert(vault.withdraw.staticCall(ethers.parseEther('1'), findStock('TSLAc')!.address, 0), 'UnsupportedToken');
  }, 180_000);

  test('cash redemption pays NAV minus the exit fee; the slippage guard works', async () => {
    const sell = ethers.parseEther('20');
    const nav = Number(ethers.formatEther(await vault.getNetAssetValue()));
    const expected = 20 * nav * (1 - 25 / 10_000);
    await expectRevert(vault.withdraw.staticCall(sell, CASH, usdc((expected * 1.01).toFixed(6))), 'Slippage');
    const before = await cash.balanceOf(owner.address);
    await send(vault.withdraw(sell, CASH, usdc((expected * 0.99).toFixed(6))));
    const got = Number(ethers.formatUnits((await cash.balanceOf(owner.address)) - before, 6));
    expect(got).toBeCloseTo(expected, 1);
    await expectRevert(vault.withdraw.staticCall(0, CASH, 0), 'ZeroAmount');
  }, 120_000);

  // ------------------------------------------------------------------ agent account
  test('owner creates an agent account with a wallet signature; the key is shown once; replays fail', async () => {
    const body = { owner: owner.address, name: 'e2e agent', maxTradeUsd: 30 };
    const sig = await signed('create', body.name, { maxTradeUsd: 30 });
    const r = await api('/api/agents/v1/accounts', { method: 'POST', json: { ...body, ...sig } });
    expect(r.status).toBe(201);
    apiKey = r.body.apiKey;
    agent = r.body.agent;
    expect(apiKey).toMatch(/^bva_[0-9a-f]{16}_/);
    expect(r.body.agent).toMatchObject({ owner: owner.address.toLowerCase(), name: 'e2e agent', limits: { maxTradeUsd: 30 }, active: true });
    expect('keyHash' in r.body.agent).toBe(false);
    expect((await api('/api/agents/v1/accounts', { method: 'POST', json: { ...body, ...sig } })).status).toBe(401);
    const other = await api('/api/agents/v1/accounts', { method: 'POST', json: { ...body, maxTradeUsd: 3000, ...sig } });
    expect(other.status).toBe(401);
  });

  test('the owner sees the agent with balances and permissions', async () => {
    const list = await api(`/api/agents/v1/accounts?owner=${owner.address}`);
    expect(list.body.agents.length).toBe(1);
    expect(list.body.agents[0].wallet.address).toBe(agent.address);
    const one = await api(`/api/agents/v1/accounts/${agent.id}`);
    expect(one.body.owner).toMatchObject({ address: owner.address.toLowerCase(), cashAllowedToSpend: 0 });
    const mine = one.body.etfs.find((e: any) => e.address === etfAddr);
    expect(mine).toMatchObject({ ownerIsManager: true, agentIsManager: false, canRebalance: false });
  });

  test('MCP: initialize, ping, notifications, tools/list, tools/call and JSON-RPC errors', async () => {
    const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'beavii' }, capabilities: { tools: {} } });
    expect((await mcp({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).body.result.protocolVersion).toBe('2025-06-18');
    expect((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await mcp({ jsonrpc: '2.0', id: 3, method: 'ping' })).body).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
    const list = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(list.body.result.tools.length).toBeGreaterThanOrEqual(9);
    expect(list.body.result.tools.find((t: any) => t.name === 'buy_etf').annotations.readOnlyHint).toBe(false);
    const acct = await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_account', arguments: {} } });
    expect(acct.body.result.isError).toBe(false);
    expect(acct.body.result.structuredContent.account.id).toBe(agent.id);
    expect(JSON.parse(acct.body.result.content[0].text).wallet.address).toBe(agent.address);
    expect((await mcp({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })).body.error.code).toBe(-32602);
    const bad = await mcp({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_etf', arguments: { etf: 'nope' } } });
    expect(bad.body.result.isError).toBe(true);
    expect((await mcp({ jsonrpc: '2.0', id: 8, method: 'resources/list' })).body.error.code).toBe(-32601);
    expect((await mcp([{ jsonrpc: '2.0', id: 9, method: 'ping' }])).status).toBe(400);
    const parse = await api('/api/agents/v1/mcp', { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: '{nope' });
    expect(parse.body.error.code).toBe(-32700);
  });

  test('discovery identifies the agent; REST read tools work', async () => {
    expect((await api('/api/agents/v1', { headers: { Authorization: `Bearer ${apiKey}` } })).body.agent.id).toBe(agent.id);
    expect((await api('/api/agents/v1', { headers: { 'X-API-Key': apiKey } })).body.agent.id).toBe(agent.id);
    const list = await tool('list_etfs', { limit: 100 });
    expect(list.body.result.etfs.some((e: any) => e.address === etfAddr)).toBe(true);
    const one = await tool('get_etf', { etf: etfAddr });
    expect(one.body.result.holdings.length).toBe(3);
    expect(one.body.result.account.address).toBe(agent.address);
    expect((await tool('get_etf', { etf: 'nope' })).status).toBe(400);
    expect((await tool('get_etf', { etf: DEP.cashToken.address })).status).toBe(404);
    const mkt = await tool('get_stock_market', { symbols: ['tAAPLc', 'MSFTc'] });
    expect(mkt.body.result.stocks.map((s: any) => s.symbol).sort()).toEqual(['AAPLc', 'MSFTc']);
    expect((await tool('get_stock_market', { query: 'tesla', limit: 5 })).body.result.stocks[0].symbol).toBe('TSLAc');
    const badBody = await api('/api/agents/v1/tools/list_etfs', { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: '{' });
    expect(badBody.status).toBe(400);
  }, 120_000);

  test('buy with owner funds needs an allowance, respects the trade limit, and delivers shares to the owner', async () => {
    const noAllowance = await tool('buy_etf', { etf: etfAddr, amountUsd: 10, fundsFrom: 'owner' });
    expect(noAllowance.status).toBe(403);
    await send(cash.approve(agent.address, usdc(25)));
    expect((await tool('buy_etf', { etf: etfAddr, amountUsd: 31, fundsFrom: 'owner' })).status).toBe(403); // over maxTradeUsd 30

    const [ownerShares, ownerCash] = await Promise.all([shares(owner.address), cash.balanceOf(owner.address)]);
    const r = await tool('buy_etf', { etf: etfAddr, amountUsd: 10, fundsFrom: 'owner' });
    expectStatus(r, 200);
    expect(r.body.result).toMatchObject({ etf: etfAddr, spentUsd: 10, sharesHeldBy: owner.address.toLowerCase() });
    expect(Object.keys(r.body.result.txs).sort()).toEqual(['deliverToOwner', 'deposit', 'pullFromOwner', ...(r.body.result.txs.approve ? ['approve'] : [])].sort());
    expect(r.body.result.gasTopUp).toMatch(/^0x/); // a brand-new agent wallet gets testnet gas
    expect(ownerCash - (await cash.balanceOf(owner.address))).toBe(usdc(10));
    // The owner is also this ITF's fee recipient, so it gets the bought shares plus the manager's 80% of the entry fee.
    const bought = ethers.parseEther(r.body.result.shares);
    const gross = (bought * 10_000n) / (10_000n - 25n);
    const managerFee = ((gross - bought) * BigInt(10_000 - DEP.factory.protocolFeeBps)) / 10_000n;
    const delta = (await shares(owner.address)) - ownerShares;
    expect(Number(delta - bought - managerFee) / Number(bought)).toBeGreaterThanOrEqual(-1e-6);
    expect(Number(delta - bought - managerFee) / Number(bought)).toBeLessThan(1e-5); // + seconds of management fee
    expect(await shares(agent.address)).toBe(0n);
    expect(await cash.allowance(owner.address, agent.address)).toBe(usdc(15));
  }, 180_000);

  test('buy and sell with the agent’s own funds keep everything in the agent wallet', async () => {
    const poor = await tool('buy_etf', { etf: etfAddr, amountUsd: 10 });
    expect(poor.status).toBe(400);
    await send(cash.transfer(agent.address, usdc(12)));
    const buy = await tool('buy_etf', { etf: etfAddr, amountUsd: 10, fundsFrom: 'agent' });
    expectStatus(buy, 200);
    expect(buy.body.result.sharesHeldBy).toBe(agent.address);
    expect(await shares(agent.address)).toBe(ethers.parseEther(buy.body.result.shares));

    const tooMuch = await tool('sell_etf', { etf: etfAddr, shares: 1000 });
    expect(tooMuch.status).toBe(400);
    const sell = await tool('sell_etf', { etf: etfAddr, all: true, minCashOut: 9 });
    expectStatus(sell, 200);
    expect(sell.body.result.cashHeldBy).toBe(agent.address);
    expect(sell.body.result.cashOut).toBeGreaterThan(9.9);
    expect(sell.body.result.cashOut).toBeLessThan(10);
    expect(await shares(agent.address)).toBe(0n);
    const slip = await tool('buy_etf', { etf: etfAddr, amountUsd: 1 });
    expectStatus(slip, 200);
    expect((await tool('sell_etf', { etf: etfAddr, all: true, minCashOut: 5 })).status).toBe(422); // Slippage
    expect(await shares(agent.address)).toBeGreaterThan(0n); // nothing sold
    expect((await tool('sell_etf', { etf: etfAddr, all: true })).status).toBe(200);
  }, 240_000);

  test('sell owner shares needs a share allowance; the cash goes to the owner', async () => {
    const none = await tool('sell_etf', { etf: etfAddr, shares: 2, sharesOf: 'owner' });
    expect(none.status).toBe(403);
    await send(vault.approve(agent.address, ethers.parseEther('3')));
    const before = await cash.balanceOf(owner.address);
    const r = await tool('sell_etf', { etf: etfAddr, shares: 2, sharesOf: 'owner' });
    expectStatus(r, 200);
    expect(r.body.result.cashHeldBy).toBe(owner.address.toLowerCase());
    expect((await cash.balanceOf(owner.address)) - before).toBe(usdc(r.body.result.cashOut));
    expect(await vault.allowance(owner.address, agent.address)).toBe(ethers.parseEther('1'));
    expect((await tool('sell_etf', { etf: etfAddr, shares: 2, sharesOf: 'owner' })).status).toBe(403); // only 1 allowed
  }, 180_000);

  test('rebalance needs the manager’s authorization; set_etf_weights needs ownership', async () => {
    expect((await tool('rebalance_etf', { etf: etfAddr })).status).toBe(403);
    await send(vault.setAgentAuthorization(agent.address, true));
    const ok = await tool('rebalance_etf', { etf: etfAddr });
    expectStatus(ok, 200);
    expect(ok.body.result.txHash).toMatch(/^0x/);
    expect((await tool('rebalance_etf', { etf: DEP.vault.address })).status).toBe(403); // flagship: not authorized
    expect((await tool('set_etf_weights', { etf: etfAddr, weights: { AAPLc: 10000 } })).status).toBe(403);
    await send(vault.setAgentAuthorization(agent.address, false));
    expect((await tool('rebalance_etf', { etf: etfAddr })).status).toBe(403);
  }, 180_000);

  test('owner changes the trade limit with a signature', async () => {
    const r = await api(`/api/agents/v1/accounts/${agent.id}`, { method: 'POST', json: { action: 'limits', details: { maxTradeUsd: 1 }, ...(await signed('limits', agent.id, { maxTradeUsd: 1 })) } });
    expectStatus(r, 200);
    expect(r.body.agent.limits.maxTradeUsd).toBe(1);
    expect((await tool('buy_etf', { etf: etfAddr, amountUsd: 2, fundsFrom: 'owner' })).status).toBe(403);
    const bad = await api(`/api/agents/v1/accounts/${agent.id}`, { method: 'POST', json: { action: 'limits', details: { maxTradeUsd: 1 }, ...(await signed('limits', agent.id, { maxTradeUsd: 999 })) } });
    expect(bad.status).toBe(401);
    expect((await api(`/api/agents/v1/accounts/${agent.id}`, { method: 'POST', json: { action: 'explode' } })).status).toBe(400);
  });

  test('agent funds go back to the owner only: withdraw_to_owner and the owner-signed withdraw', async () => {
    const before = await cash.balanceOf(owner.address);
    const agentCash = await cash.balanceOf(agent.address);
    expect(agentCash).toBeGreaterThan(0n);
    const half = Number(ethers.formatUnits(agentCash / 2n, 6));
    const r = await tool('withdraw_to_owner', { asset: 'cash', amount: half });
    expectStatus(r, 200);
    expect(r.body.result.to).toBe(owner.address.toLowerCase());
    const rest = await api(`/api/agents/v1/accounts/${agent.id}`, { method: 'POST', json: { action: 'withdraw', details: { asset: 'cash', amount: 'all' }, ...(await signed('withdraw', agent.id, { asset: 'cash', amount: 'all' })) } });
    expectStatus(rest, 200);
    expect(await cash.balanceOf(agent.address)).toBe(0n);
    expect((await cash.balanceOf(owner.address)) - before).toBe(agentCash);
    expect((await tool('withdraw_to_owner', { asset: 'cash', amount: 1 })).status).toBe(400);
    // Sponsored testnet gas stays in the agent wallet (ethWithdrawReserve), so owners cannot drain the protocol's ETH.
    const eth = await tool('withdraw_to_owner', { asset: 'eth', amount: 'all' });
    if (process.env.AGENT_GAS_SPONSOR === 'off') {
      expectStatus(eth, 200);
    } else {
      expect(eth.status).toBe(400);
      expect(eth.body.error).toContain('keeps');
    }
  }, 180_000);

  test('reads are rate limited at 60/min per agent with Retry-After', async () => {
    let limited: Awaited<ReturnType<typeof api>> | null = null;
    for (let i = 0; i < 70 && !limited; i++) {
      const r = await api('/api/agents/v1/tools/get_etf', { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, json: { etf: 'nope' } });
      if (r.status === 429) limited = r;
    }
    expect(limited?.status).toBe(429);
    expect(Number(limited!.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('rotate issues a new key and kills the old one; revoke kills the key but keeps the account', async () => {
    const rot = await api(`/api/agents/v1/accounts/${agent.id}`, { method: 'POST', json: { action: 'rotate', details: {}, ...(await signed('rotate', agent.id, {})) } });
    expectStatus(rot, 200);
    const oldKey = apiKey;
    apiKey = rot.body.apiKey;
    expect(apiKey).not.toBe(oldKey);
    expect((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, oldKey)).status).toBe(401);
    expect((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);

    const rev = await api(`/api/agents/v1/accounts/${agent.id}`, { method: 'POST', json: { action: 'revoke', details: {}, ...(await signed('revoke', agent.id, {})) } });
    expectStatus(rev, 200);
    expect(rev.body.agent.active).toBe(false);
    expect((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    expect((await api(`/api/agents/v1/accounts?owner=${owner.address}`)).body.agents[0].account.active).toBe(false);
  });
});
