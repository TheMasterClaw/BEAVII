/**
 * ensureGas (agent gas sponsorship, audit N-02) with the chain mocked: top-ups go through the shared signer queue,
 * respect the sponsor floor, and a refused or failed top-up gives back the wallet's cooldown (but still counts against
 * the day's budget, which lives in the shared rate-limit store and only counts up).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { ethers } from 'ethers';

// mock.module is process-wide in bun, so the fakes only apply while this file runs; other files get the real modules.
// Copy the real exports first: bun patches the module namespace in place, so reading them later would hit the mock.
const realVault = { ...(await import('@/lib/stock-vault')) };
const realAgent = { ...(await import('@/lib/stock-agent')) };
let active = false;
beforeAll(() => void (active = true));
afterAll(() => void (active = false));

const eth = (n: string) => ethers.parseEther(n);
const SPONSOR = '0x00000000000000000000000000000000000000Aa';
const balances = new Map<string, bigint>();
const sent: { to: string; value: bigint }[] = [];
let queued = 0;
let failSend = false;

const fakeProvider = { getBalance: async (a: string) => balances.get(a.toLowerCase()) ?? BigInt(0) };
const fakeSigner = {
  address: SPONSOR,
  sendTransaction: async (tx: { to: string; value: bigint }) => {
    if (failSend) throw new Error('rpc down');
    sent.push(tx);
    return { hash: `0xhash${sent.length}`, wait: async () => ({ status: 1 }) };
  },
};
mock.module('@/lib/stock-vault', () => ({
  ...realVault,
  getBaseSepoliaProvider: () => (active ? fakeProvider : realVault.getBaseSepoliaProvider()),
  getStockAgentSigner: () => (active ? fakeSigner : realVault.getStockAgentSigner()),
}));
mock.module('@/lib/stock-agent', () => ({
  ...realAgent,
  withAgentSigner: <T,>(fn: () => Promise<T>) => {
    if (!active) return realAgent.withAgentSigner(fn);
    queued++;
    return fn();
  },
}));

delete process.env.AGENT_GAS_SPONSOR;
const { ensureGas, ethWithdrawReserve } = await import('@/lib/agent-accounts/wallet');

const wallet = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;

beforeEach(() => {
  sent.length = 0;
  queued = 0;
  failSend = false;
  balances.set(SPONSOR.toLowerCase(), eth('1'));
});

describe('ensureGas', () => {
  test('no top-up when the agent already has gas', async () => {
    balances.set(wallet(1), eth('0.01'));
    expect(await ensureGas(wallet(1))).toBeNull();
    expect(sent.length).toBe(0);
  });

  test('tops up through the shared signer queue, then enforces the per-wallet cooldown', async () => {
    expect(await ensureGas(wallet(2))).toBe('0xhash1');
    expect(queued).toBe(1);
    expect(sent[0]).toEqual({ to: wallet(2), value: eth('0.001') });
    await expect(ensureGas(wallet(2))).rejects.toThrow('topped up recently');
  });

  test('refuses below the sponsor floor and gives the cooldown back', async () => {
    balances.set(SPONSOR.toLowerCase(), eth('0.0105')); // 0.0105 - 0.001 < 0.01 floor
    await expect(ensureGas(wallet(3))).rejects.toThrow('protocol gas is low');
    expect(sent.length).toBe(0);
    balances.set(SPONSOR.toLowerCase(), eth('1'));
    expect(await ensureGas(wallet(3))).toBe('0xhash1'); // not stuck in cooldown
  });

  test('a send that never broadcast is rolled back too', async () => {
    failSend = true;
    await expect(ensureGas(wallet(4))).rejects.toThrow('rpc down');
    failSend = false;
    expect(await ensureGas(wallet(4))).toBe('0xhash1');
  });

  test('daily budget (0.02 ETH) caps total sponsorship across wallets', async () => {
    let ok = 0;
    for (let i = 100; i < 140; i++) {
      try {
        await ensureGas(wallet(i));
        ok++;
      } catch (e) {
        expect((e as Error).message).toContain('used up for today');
      }
    }
    // Earlier tests used 5 slots of today's budget: 3 top-ups plus 2 attempts that never broadcast.
    expect(ok).toBe(20 - 5);
  });
});

test('sponsored wallets keep a full top-up when withdrawing ETH, so sponsored gas cannot be cashed out', () => {
  expect(ethWithdrawReserve()).toBe(eth('0.0003') + eth('0.001'));
});
