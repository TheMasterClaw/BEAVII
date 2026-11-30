/**
 * Live Base Sepolia state: the deployment is wired the way the app assumes, the deployed bytecode is the code in
 * contracts/, prices are fresh, roles are in place, and the app's read helpers agree with raw contract reads.
 */
import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { DEP, compileContracts, maskImmutables, retry, rpc, stripMetadata } from '../helpers';

const { STOCKS, CASH_TOKEN, EXCHANGE_ADDRESS, STOCK_VAULT } = await import('@/config/base-sepolia');
const { multicall, b20Iface, exchangeIface, MINT_ROLE, getStockExchange } = await import('@/lib/stock-vault');
const etf = await import('@/lib/etf');

const factory = new ethers.Contract(DEP.factory.address, etf.ETF_FACTORY_ABI, rpc());
const exchange = new ethers.Contract(EXCHANGE_ADDRESS, etf.STOCK_EXCHANGE_ABI, rpc());
const BURN_ROLE = ethers.id('BURN_ROLE');
const roleIface = new ethers.Interface(['function hasRole(bytes32 role, address account) view returns (bool)']);

describe('network', () => {
  test('RPC is Base Sepolia', async () => {
    expect((await rpc().getNetwork()).chainId).toBe(84532n);
  });
});

describe('deployed bytecode is the code in contracts/', () => {
  const out = compileContracts();
  const runtime = (name: string) => out.contracts[`contracts/${name}.sol`][name].evm.deployedBytecode;

  for (const [name, address] of [
    ['StockExchange', DEP.exchange.address],
    ['ETFFactory', DEP.factory.address],
    ['StockBasketVault', DEP.factory.implementation],
  ] as const) {
    test(`${name} at ${address}`, async () => {
      const onchain = await retry(() => rpc().getCode(address));
      expect(onchain.length).toBeGreaterThan(2);
      const { object, immutableReferences } = runtime(name);
      const deployed = stripMetadata(maskImmutables(onchain, immutableReferences));
      const source = stripMetadata(object);
      expect(deployed.length).toBe(source.length);
      expect(deployed === source).toBe(true);
    });
  }

  test('the flagship is an EIP-1167 clone of a vault implementation', async () => {
    const code = await rpc().getCode(STOCK_VAULT.address);
    expect(code.slice(0, 22)).toBe('0x363d3d373d3d3d363d73');
    const impl = ethers.getAddress('0x' + code.slice(22, 62));
    expect([DEP.factory.implementation, ...DEP.legacy.map((l) => l.factory.implementation)]).toContain(impl);
  });
});

describe('wiring', () => {
  test('exchange: cash token, owner, factory', async () => {
    const [cash, owner, f, maxAge] = await Promise.all([exchange.cashToken(), exchange.owner(), exchange.factory(), exchange.maxPriceAge()]);
    expect(cash).toBe(CASH_TOKEN.address);
    expect(owner).toBe(DEP.deployer);
    expect(f).toBe(DEP.factory.address);
    expect(Number(maxAge)).toBeGreaterThan(0);
  });

  test('factory: implementation, exchange, treasury, protocol fee within the cap', async () => {
    const [impl, ex, treasury, bps, cap] = await Promise.all([
      factory.implementation(),
      factory.exchange(),
      factory.treasury(),
      factory.protocolFeeBps(),
      factory.MAX_PROTOCOL_FEE_BPS(),
    ]);
    expect(impl).toBe(DEP.factory.implementation);
    expect(ex).toBe(DEP.exchange.address);
    expect(treasury).toBe(DEP.factory.treasury);
    expect(Number(bps)).toBe(DEP.factory.protocolFeeBps);
    expect(bps).toBeLessThanOrEqual(cap);
  });

  test('flagship is registered with the exchange and listed by a factory', async () => {
    expect(await exchange.isVault(STOCK_VAULT.address)).toBe(true);
    expect(await etf.isFactoryEtf(STOCK_VAULT.address)).toBe(true);
    expect(await etf.isFactoryEtf(ethers.Wallet.createRandom().address)).toBe(false);
  });

  test('the server signer is a separate key, authorized on the exchange and the flagship, with gas', async () => {
    const agent = new ethers.Wallet(process.env.STOCK_AGENT_PRIVATE_KEY!).address;
    expect(agent).not.toBe(DEP.deployer);
    const vault = etf.getEtfVault(STOCK_VAULT.address);
    expect(await exchange.authorizedAgents(agent)).toBe(true);
    expect(await vault.authorizedAgents(agent)).toBe(true);
    expect(await rpc().getBalance(agent)).toBeGreaterThanOrEqual(ethers.parseEther('0.003')); // faucet floor
  });

  test('the exchange holds MINT and BURN on tUSDC and on every one of the 415 stocks', async () => {
    const tokens = [CASH_TOKEN.address, ...STOCKS.map((s) => s.address)];
    const res = await retry(() =>
      multicall<boolean>(tokens.flatMap((t) => [MINT_ROLE, BURN_ROLE].map((role) => ({ target: t, iface: roleIface, fn: 'hasRole', args: [role, EXCHANGE_ADDRESS] })))),
    );
    const missing = tokens.filter((_, i) => res[i * 2] !== true || res[i * 2 + 1] !== true);
    expect(missing).toEqual([]);
  });
});

describe('prices on the exchange', () => {
  test('every stock is listed with a non-zero price younger than maxPriceAge', async () => {
    const maxAge = Number(await exchange.maxPriceAge());
    const res = await retry(() =>
      multicall<bigint | boolean>(STOCKS.flatMap((s) => ['isListed', 'price', 'priceUpdatedAt'].map((fn) => ({ target: EXCHANGE_ADDRESS, iface: exchangeIface, fn, args: [s.address] })))),
    );
    const now = Math.floor(Date.now() / 1000);
    const unlisted = STOCKS.filter((_, i) => res[i * 3] !== true).map((s) => s.symbol);
    const unpriced = STOCKS.filter((_, i) => !res[i * 3 + 1]).map((s) => s.symbol);
    const stale = STOCKS.filter((_, i) => now - Number(res[i * 3 + 2] ?? 0) > maxAge).map((s) => s.symbol);
    expect({ unlisted }).toEqual({ unlisted: [] });
    expect({ unpriced }).toEqual({ unpriced: [] });
    expect({ stale }).toEqual({ stale: [] });
  });

  test('getListedTokens matches the catalog', async () => {
    const listed: string[] = await getStockExchange().getListedTokens();
    expect(new Set(listed.map((a) => a.toLowerCase()))).toEqual(new Set(STOCKS.map((s) => s.address.toLowerCase())));
  });

  test('B-20 tokens report the decimals and symbols the catalog says', async () => {
    const sample = STOCKS.filter((_, i) => i % 20 === 0);
    const res = await multicall<unknown>(sample.flatMap((s) => [{ target: s.address, iface: b20Iface, fn: 'decimals' }, { target: s.address, iface: b20Iface, fn: 'symbol' }]));
    sample.forEach((s, i) => {
      expect({ s: s.symbol, d: Number(res[i * 2]) }).toEqual({ s: s.symbol, d: s.decimals });
      expect({ s: s.symbol, sym: res[i * 2 + 1] }).toEqual({ s: s.symbol, sym: s.testSymbol });
    });
  });
});

describe('app read helpers agree with the chain', () => {
  test('listEtfs includes the flagship and every factory ETF', async () => {
    const list = await etf.listEtfs();
    const all = [...(await factory.allETFs()), ...(await new ethers.Contract(DEP.legacy[0].factory.address, etf.ETF_FACTORY_ABI, rpc()).allETFs())];
    expect(list.length).toBe(new Set(all.map((a: string) => a.toLowerCase())).size);
    expect(list.some((e) => e.address === STOCK_VAULT.address)).toBe(true);
  });

  test('flagship detail: weights, value and NAV are internally consistent', async () => {
    const d = await etf.readEtfDetail(STOCK_VAULT.address, DEP.deployer);
    expect(d.symbol).toBe('bMAG7');
    expect(d.holdings.reduce((a, h) => a + h.targetWeightBps, 0)).toBe(10_000);
    const sum = d.holdings.reduce((a, h) => a + h.valueUsd, 0);
    expect(sum).toBeCloseTo(d.totalValueUsd, 2);
    if (d.totalShares > 0) expect(d.navPerShare * d.totalShares).toBeCloseTo(d.totalValueUsd, 0);
    for (const h of d.holdings) {
      expect(h.priceUsd).toBeGreaterThan(0);
      expect(h.symbol).toStartWith('t');
    }
    expect(d.account?.address).toBe(DEP.deployer);
  });

  test('readPortfolio returns cash and positions for the deployer', async () => {
    const p = await etf.readPortfolio(DEP.deployer);
    expect(p.account).toBe(DEP.deployer);
    expect(p.cash).toBeGreaterThanOrEqual(0);
    for (const pos of p.positions) expect(pos.valueUsd).toBeCloseTo(pos.shares * pos.etf.navPerShare, 6);
  });

  test('readPortfolio of a brand-new wallet is empty', async () => {
    const p = await etf.readPortfolio(ethers.Wallet.createRandom().address);
    expect(p).toMatchObject({ cash: 0, positions: [], managed: [] });
  });
});
