/** Agent gateway: ITF management + options tools (argument validation, no chain calls) and workflow playbooks. */
import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

const agents = await import('@/lib/external-agents');
const itf = await import('@/lib/agent-tools/itf');
const opts = await import('@/lib/agent-tools/options');
const wf = await import('@/lib/agent-tools/workflows');
const { listedExpiries, DEFAULT_OPTION_PARAMS } = await import('@/lib/options-math');
const { STOCKS } = await import('@/config/base-sepolia');

describe('tool catalog', () => {
  test('exposes ITF management and options tools alongside the originals', () => {
    const names = agents.AGENT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        'create_etf',
        'set_etf_basket',
        'configure_etf',
        'transfer_etf_to_owner',
        'get_options_market',
        'quote_option',
        'buy_option',
        'sell_option',
        'exercise_option',
        'get_option_positions',
        'options_liquidity',
      ]),
    );
    const kinds = Object.fromEntries(agents.AGENT_TOOLS.map((t) => [t.name, t.kind]));
    expect(kinds.get_options_market).toBe('read');
    expect(kinds.quote_option).toBe('read');
    expect(kinds.get_option_positions).toBe('read');
    for (const n of ['create_etf', 'set_etf_basket', 'configure_etf', 'buy_option', 'sell_option', 'exercise_option', 'options_liquidity']) {
      expect(kinds[n]).toBe('write');
    }
    // Still no way for an agent to move the oracle.
    expect(names).not.toContain('sync_prices');
    expect(names).not.toContain('set_vols');
  });
});

describe('ITF argument parsing', () => {
  const [a, b, c] = STOCKS;
  test('weights: totals 10000, drops zeros, resolves symbols', () => {
    const rows = itf.parseWeights({ [a.symbol]: 5000, [b.symbol]: 5000, [c.symbol]: 0 });
    expect(rows.map((r) => r.symbol)).toEqual([a.symbol, b.symbol]);
    expect(rows.every((r) => ethers.isAddress(r.address))).toBe(true);
  });
  test('weights: rejects bad totals, unknown stocks, fractions, duplicates', () => {
    expect(() => itf.parseWeights({ [a.symbol]: 5000 })).toThrow(/10000/);
    expect(() => itf.parseWeights({ NOPE_XYZ: 10000 })).toThrow(/unknown stocks/);
    expect(() => itf.parseWeights({ [a.symbol]: 5000.5, [b.symbol]: 4999.5 })).toThrow(/whole bps/);
    expect(() => itf.parseWeights({ [a.symbol]: 5000, [a.testSymbol]: 5000 })).toThrow(/twice/);
    expect(() => itf.parseWeights([])).toThrow();
  });
  test('fees: contract limits, fallback for missing fields', () => {
    expect(itf.parseFees(undefined)).toEqual({ managementFeeBps: 0, entryFeeBps: 0, exitFeeBps: 0 });
    expect(itf.parseFees({ managementFeeBps: 100 }, { managementFeeBps: 50, entryFeeBps: 10, exitFeeBps: 20 })).toEqual({
      managementFeeBps: 100,
      entryFeeBps: 10,
      exitFeeBps: 20,
    });
    expect(() => itf.parseFees({ managementFeeBps: 501 })).toThrow();
    expect(() => itf.parseFees({ entryFeeBps: 101 })).toThrow();
    expect(() => itf.parseFees({ exitFeeBps: -1 })).toThrow();
  });
});

describe('options argument parsing', () => {
  const now = Math.floor(Date.now() / 1000);
  const open = listedExpiries(now, DEFAULT_OPTION_PARAMS);
  test('expiry accepts unix seconds and YYYY-MM-DD for open Fridays only', () => {
    expect(opts.expiryArg(open[0])).toBe(open[0]);
    expect(opts.expiryArg(new Date(open[0] * 1000).toISOString().slice(0, 10))).toBe(open[0]);
    expect(() => opts.expiryArg(open[0] + 86400)).toThrow(/open Friday/);
    expect(() => opts.expiryArg('next week')).toThrow(/YYYY-MM-DD/);
  });
  test('strike must sit on the grid', () => {
    expect(opts.strikeArg(100).strike8).toBe(BigInt(100e8));
    expect(opts.strikeArg(12.5).strike8).toBe(BigInt(12.5e8));
    expect(() => opts.strikeArg(101.3)).toThrow(/grid/);
    expect(() => opts.strikeArg(0)).toThrow();
  });
  test('size: fractional micro options, min 0.001', () => {
    expect(opts.sizeArg(0.001)).toBe(ethers.parseEther('0.001'));
    expect(opts.sizeArg(2.5)).toBe(ethers.parseEther('2.5'));
    expect(() => opts.sizeArg(0.0005)).toThrow(/at least/);
  });
});

describe('workflows', () => {
  test('every workflow references only real tools and renders with defaults', () => {
    const tools = new Set(agents.AGENT_TOOLS.map((t) => t.name));
    expect(wf.WORKFLOWS.length).toBeGreaterThanOrEqual(5);
    for (const w of wf.WORKFLOWS) {
      const text = w.render({});
      const used = [...text.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map((m) => m[1]).filter((n) => /^(get|list|buy|sell|create|set|configure|transfer|quote|exercise|options|rebalance|withdraw)_/.test(n));
      for (const n of used) expect(tools.has(n)).toBe(true);
      expect(text).toContain('get_account');
    }
  });
  test('renderWorkflow fills arguments and reports missing required ones', () => {
    const r = wf.renderWorkflow('trade_options', { symbol: 'NVDAc', view: 'bearish', budgetUsd: 25 })!;
    expect(r.missing).toEqual([]);
    expect(r.text).toContain('NVDAc');
    expect(r.text).toContain('puts');
    expect(r.text).toContain('$25');
    expect(wf.renderWorkflow('launch_itf', {})!.missing).toEqual(['theme']);
    expect(wf.renderWorkflow('nope')).toBeNull();
  });
});
