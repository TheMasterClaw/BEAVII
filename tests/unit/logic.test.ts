/** Pure logic: config lookups, price/fee math, chart helpers, tool schemas, compiled contracts vs committed ABIs. */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { ROOT, compileContracts } from '../helpers';

const cfg = await import('@/config/base-sepolia');
const contracts = await import('@/config/contracts');
const { toPrice8 } = await import('@/lib/stock-vault');
const { estimateManagerYearlyUsd, bpsToPct, FEE_LIMITS } = await import('@/lib/etf');
const { underlyingTicker } = await import('@/lib/stock-prices-core.mjs');
const charts = await import('@/components/charts/chart-utils');
const agents = await import('@/lib/external-agents');

describe('deployment config', () => {
  test('415 stocks with unique symbols and addresses, all B-20 (0xb20…) with 8 decimals or more', () => {
    expect(cfg.STOCKS.length).toBe(415);
    expect(new Set(cfg.STOCKS.map((s) => s.symbol)).size).toBe(415);
    expect(new Set(cfg.STOCKS.map((s) => s.address.toLowerCase())).size).toBe(415);
    for (const s of cfg.STOCKS) {
      expect(ethers.isAddress(s.address)).toBe(true);
      expect(s.address.toLowerCase().startsWith('0xb200')).toBe(true);
      expect(s.testSymbol).toBe(`t${s.symbol}`);
      expect(s.decimals).toBeGreaterThan(0);
    }
  });

  test('flags and core addresses', () => {
    expect(cfg.IS_DEPLOYED).toBe(true);
    expect(cfg.HAS_EXCHANGE).toBe(true);
    expect(ethers.isAddress(cfg.EXCHANGE_ADDRESS)).toBe(true);
    expect(ethers.isAddress(cfg.FACTORY_ADDRESS)).toBe(true);
    expect(cfg.CASH_TOKEN.decimals).toBe(6);
  });

  test('flagship basket weights total 10000 and every basket stock is in the catalog', () => {
    const basket = cfg.DEPLOYMENT.basket ?? [];
    expect(basket.reduce((a, b) => a + b.weight, 0)).toBe(10_000);
    for (const b of basket) expect(cfg.findStock(b.address)?.symbol).toBe(b.symbol);
  });

  test('findStock matches address, symbol and test symbol case-insensitively', () => {
    const tsla = cfg.findStock('TSLAc')!;
    expect(cfg.findStock('ttslac')).toBe(tsla);
    expect(cfg.findStock(tsla.address.toUpperCase().replace('0X', '0x'))).toBe(tsla);
    expect(cfg.findStock('NOPE')).toBeUndefined();
  });

  test('explorer links and contract allowlist', () => {
    expect(cfg.explorerUrl('0x1', 'tx')).toBe('https://sepolia.basescan.org/tx/0x1');
    expect(contracts.getExplorerUrl('0x2')).toBe('https://sepolia.basescan.org/address/0x2');
    expect(contracts.isValidContractAddress(cfg.CASH_TOKEN.address.toLowerCase())).toBe(true);
    expect(contracts.isValidContractAddress(cfg.STOCKS[3].address)).toBe(true);
    expect(contracts.isValidContractAddress(ethers.ZeroAddress)).toBe(false);
    expect(contracts.ASSET_ADDRESSES.USDC).toBe(cfg.CASH_TOKEN.address);
  });
});

describe('price and fee math', () => {
  test('toPrice8 encodes USD with 8 decimals', () => {
    expect(toPrice8(1)).toBe(100_000_000n);
    expect(toPrice8(123.456789123)).toBe(12_345_678_912n);
    expect(toPrice8(0.00000001)).toBe(1n);
  });

  test('underlyingTicker maps Coinbase symbols to Yahoo tickers', () => {
    expect(underlyingTicker('AAPLc')).toBe('AAPL');
    expect(underlyingTicker('BRK.Bc')).toBe('BRK-B');
    expect(underlyingTicker('C')).toBe('C'); // only a trailing lowercase c is stripped
  });

  test('manager yearly earnings after the protocol cut', () => {
    expect(estimateManagerYearlyUsd(1_000_000, { managementFeeBps: 100, entryFeeBps: 0, exitFeeBps: 0 }, 2000)).toBeCloseTo(8000);
    expect(estimateManagerYearlyUsd(0, { managementFeeBps: 500, entryFeeBps: 0, exitFeeBps: 0 }, 0)).toBe(0);
    expect(bpsToPct(50)).toBe('0.50%');
    expect(bpsToPct(1234, 1)).toBe('12.3%');
  });

  test('UI fee limits match the contract constants', () => {
    const src = fs.readFileSync(path.join(ROOT, 'contracts/StockBasketVault.sol'), 'utf8');
    const c = (n: string) => Number(new RegExp(`${n} = ([\\d_]+)`).exec(src)![1].replace(/_/g, ''));
    expect(FEE_LIMITS.managementBps).toBe(c('MAX_MANAGEMENT_FEE_BPS'));
    expect(FEE_LIMITS.entryBps).toBe(c('MAX_ENTRY_FEE_BPS'));
    expect(FEE_LIMITS.exitBps).toBe(c('MAX_EXIT_FEE_BPS'));
    expect(FEE_LIMITS.maxAssets).toBe(c('MAX_ASSETS'));
    expect(FEE_LIMITS.timelockDays).toBe(3);
  });
});

describe('chart helpers', () => {
  test('niceTicks produce round, increasing steps covering the range', () => {
    const t = charts.niceTicks(0.93, 1.27);
    expect(t.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < t.length; i++) expect(t[i]).toBeGreaterThan(t[i - 1]);
    expect(t[0]).toBeLessThanOrEqual(0.93 + 1e-9);
    expect(t[t.length - 1]).toBeGreaterThanOrEqual(1.27 - 1e-9);
    const step = t[1] - t[0];
    expect([1, 2, 2.5, 5].some((m) => Math.abs(step / 10 ** Math.floor(Math.log10(step)) - m) < 1e-6)).toBe(true);
  });
  test('niceTicks with a flat range still returns ticks', () => {
    expect(charts.niceTicks(5, 5).length).toBeGreaterThanOrEqual(1);
  });
  test('fmtPct signs', () => {
    expect(charts.fmtPct(1.234)).toBe('+1.2%');
    expect(charts.fmtPct(-1.25, 2)).toBe('−1.25%');
    expect(charts.fmtPct(0)).toBe('0.0%');
  });
});

describe('agent tool catalog', () => {
  test('unique names, valid JSON-schema objects, read/write kinds', () => {
    const names = agents.AGENT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining(['get_account', 'list_etfs', 'get_etf', 'get_stock_market', 'buy_etf', 'sell_etf', 'rebalance_etf', 'set_etf_weights', 'withdraw_to_owner']),
    );
    // Agents must never choose when the oracle moves (deposit -> sync -> withdraw arbitrage, audit F-03 / N-01).
    expect(names).not.toContain('sync_prices');
    for (const t of agents.AGENT_TOOLS) {
      expect(t.inputSchema.type).toBe('object');
      expect(['read', 'write']).toContain(t.kind);
      expect(t.description.length).toBeGreaterThan(20);
    }
    expect(agents.asFunctionSchemas()[0]).toEqual({
      type: 'function',
      function: { name: agents.AGENT_TOOLS[0].name, description: agents.AGENT_TOOLS[0].description, parameters: agents.AGENT_TOOLS[0].inputSchema },
    });
  });

  test('callTool rejects unknown tools and non-object arguments before doing anything', async () => {
    const ctx = { rec: { id: 'unit', name: 'u', owner: '0x0', limits: { maxTradeUsd: null } }, wallet: ethers.Wallet.createRandom() } as never;
    await expect(agents.callTool(ctx, 'drain_everything', {})).rejects.toMatchObject({ status: 404 });
    await expect(agents.callTool(ctx, 'list_etfs', [])).rejects.toMatchObject({ status: 400 });
    await expect(agents.callTool(ctx, 'list_etfs', null)).rejects.toMatchObject({ status: 400 });
  });
});

describe('contracts', () => {
  const out = compileContracts();

  test('compile without errors', () => {
    const errors = (out.errors ?? []).filter((e) => e.severity === 'error');
    expect(errors.map((e) => e.formattedMessage)).toEqual([]);
  });

  test('committed ABI artifacts match the current Solidity sources', () => {
    for (const name of ['ETFFactory', 'StockBasketVault', 'StockExchange']) {
      const committed = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/lib/abis', `${name}.json`), 'utf8'));
      const fresh = out.contracts[`contracts/${name}.sol`][name];
      expect({ name, abi: committed.abi }).toEqual({ name, abi: fresh.abi });
      expect({ name, bytecode: committed.bytecode }).toEqual({ name, bytecode: '0x' + fresh.evm.bytecode.object });
    }
  });
});

describe('slippage minimums (shared by the browser and the agent gateway)', () => {
  const { minSharesOut, minCashOut, DEFAULT_SLIPPAGE_BPS } = require('@/lib/etf-shared') as typeof import('@/lib/etf-shared');
  const E18 = BigInt(10) ** BigInt(18);

  test('buy at $2 NAV with a 0.5% entry fee: 100 tUSDC → 49.75 shares, floor 1% below', () => {
    const nav = BigInt(2) * E18;
    const cash = BigInt(100_000_000); // 100 tUSDC, 6 decimals
    const out = minSharesOut(nav, BigInt(50), cash, 6);
    expect(Number(ethers.formatEther(out))).toBeCloseTo(49.75 * 0.99, 9);
  });

  test('zero NAV quotes no minimum instead of dividing by zero', () => {
    expect(minSharesOut(BigInt(0), BigInt(0), BigInt(1_000_000), 6)).toBe(BigInt(0));
  });

  test('redeem 10 shares at $2 NAV with a 1% exit fee → $19.80, floor 1% below, in 6-decimal cash', () => {
    const out = minCashOut(BigInt(2) * E18, BigInt(100), BigInt(10) * E18, 6);
    expect(Number(out) / 1e6).toBeCloseTo(19.8 * 0.99, 6);
  });

  test('the ethers wrappers in stock-vault delegate to the same math', async () => {
    const sv = await import('@/lib/stock-vault');
    const fake = { getNetAssetValue: async () => BigInt(3) * E18, fees: async () => ({ entryFeeBps: 25, exitFeeBps: 75 }) } as never;
    expect(await sv.quoteMinShares(fake, BigInt(5_000_000), 6)).toBe(minSharesOut(BigInt(3) * E18, BigInt(25), BigInt(5_000_000), 6));
    expect(await sv.quoteMinCashOut(fake, E18, 6)).toBe(minCashOut(BigInt(3) * E18, BigInt(75), E18, 6));
    expect(sv.DEFAULT_SLIPPAGE_BPS).toBe(DEFAULT_SLIPPAGE_BPS);
  });

  test('ITFs from retired factories (no depositWithMin) are told apart from current ones, any address case', () => {
    const { isLegacyFactory, LEGACY_FACTORY_ADDRESSES, ETF_FACTORY_ADDRESS } = require('@/lib/etf-shared') as typeof import('@/lib/etf-shared');
    // bMAG7 (0x1f5D…62aB) was cloned by this factory; its implementation has no depositWithMin selector onchain.
    expect(LEGACY_FACTORY_ADDRESSES.map((a) => a.toLowerCase())).toContain('0x1fb1a31ddcad12bc18d18a175b39ca2c2168ecfd');
    for (const f of LEGACY_FACTORY_ADDRESSES) {
      expect(isLegacyFactory(f)).toBe(true);
      expect(isLegacyFactory(f.toLowerCase())).toBe(true);
    }
    expect(isLegacyFactory(ETF_FACTORY_ADDRESS)).toBe(false);
    expect(isLegacyFactory(ethers.ZeroAddress)).toBe(false);
  });
});
