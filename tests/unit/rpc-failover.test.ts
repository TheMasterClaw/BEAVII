/** Primary/fallback RPC behaviour against local fake JSON-RPC servers. No external network. */
import { afterAll, describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { FailoverJsonRpcProvider, fallbackRpcUrls, rpcFailoverStats, rpcHost } from '@/lib/rpc-failover';

type Mode = 'ok' | 'http500' | 'rpcError';
function fakeNode(block: number, mode: () => Mode) {
  const hits = { n: 0 };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      hits.n++;
      const m = mode();
      if (m === 'http500') return new Response('upstream down', { status: 500 });
      const body = await req.json();
      const one = (p: { id: number; method: string }) =>
        m === 'rpcError'
          ? { jsonrpc: '2.0', id: p.id, error: { code: 3, message: 'execution reverted', data: '0x' } }
          : { jsonrpc: '2.0', id: p.id, result: p.method === 'eth_blockNumber' ? ethers.toQuantity(block) : '0x' };
      return Response.json(Array.isArray(body) ? body.map(one) : one(body));
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, hits, stop: () => server.stop(true) };
}

let primaryMode: Mode = 'ok';
const primary = fakeNode(100, () => primaryMode);
const fallback = fakeNode(200, () => 'ok');
const DEAD = 'http://127.0.0.1:9'; // discard port: connection refused
afterAll(() => {
  primary.stop();
  fallback.stop();
});

const net = { chainId: 84532, name: 'base-sepolia' };
const make = (p: string, fallbacks: string[]) => new FailoverJsonRpcProvider(p, fallbacks, net, { staticNetwork: true, batchMaxCount: 1 });

describe('FailoverJsonRpcProvider', () => {
  test('uses only the primary while it is healthy', async () => {
    primaryMode = 'ok';
    const before = fallback.hits.n;
    expect(await make(primary.url, [fallback.url]).getBlockNumber()).toBe(100);
    expect(fallback.hits.n).toBe(before);
  });

  test('moves to the fallback when the primary is unreachable, and counts it', async () => {
    const before = rpcFailoverStats.count;
    expect(await make(DEAD, [fallback.url]).getBlockNumber()).toBe(200);
    expect(rpcFailoverStats.count).toBe(before + 1);
  });

  test('moves to the fallback on an HTTP 5xx from the primary', async () => {
    primaryMode = 'http500';
    expect(await make(primary.url, [fallback.url]).getBlockNumber()).toBe(200);
    primaryMode = 'ok';
  });

  test('never retries a JSON-RPC error (a revert) on the fallback', async () => {
    primaryMode = 'rpcError';
    const before = fallback.hits.n;
    await expect(make(primary.url, [fallback.url]).call({ to: ethers.ZeroAddress, data: '0x' })).rejects.toThrow();
    expect(fallback.hits.n).toBe(before);
    primaryMode = 'ok';
  });

  test('with no fallbacks, a dead primary still throws', async () => {
    await expect(make(DEAD, []).getBlockNumber()).rejects.toThrow();
  });
});

describe('fallbackRpcUrls / rpcHost', () => {
  const PUB = 'https://sepolia.base.org';
  test('private primary falls back to the configured list, then the public RPC; never to itself', () => {
    expect(fallbackRpcUrls('https://paid.example/key', PUB, 'https://b.example, https://paid.example/key,')).toEqual(['https://b.example', PUB]);
  });
  test('public primary with nothing configured has no fallback', () => {
    expect(fallbackRpcUrls(PUB, PUB, undefined)).toEqual([]);
  });
  test('rpcHost drops path and query, where API keys live', () => {
    expect(rpcHost('https://base-sepolia.g.alchemy.com/v2/SECRET?x=1')).toBe('base-sepolia.g.alchemy.com');
  });
});
