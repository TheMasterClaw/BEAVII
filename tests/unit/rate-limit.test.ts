/** Shared rate limiter: window semantics in memory, the Redis REST pipeline, and fallback when the backend fails. */
import { afterEach, describe, expect, test } from 'bun:test';
import { __resetRateLimits, limit, rateLimitBackend, releaseCooldown, takeCooldown } from '@/lib/rate-limit';

const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
  __resetRateLimits();
}

afterEach(() => {
  for (const k of ENV_KEYS) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]));
  globalThis.fetch = realFetch;
  __resetRateLimits();
});

describe('memory backend', () => {
  test('allows `max` hits per window, then returns seconds to wait', async () => {
    clearEnv();
    expect(rateLimitBackend()).toBe('memory');
    for (let i = 0; i < 3; i++) expect(await limit('t:a', 3, 60_000)).toBeNull();
    const wait = await limit('t:a', 3, 60_000);
    expect(wait).toBeGreaterThan(55);
    expect(wait).toBeLessThanOrEqual(60);
    expect(await limit('t:b', 3, 60_000)).toBeNull(); // keys are independent
  });

  test('a cooldown is taken once until released', async () => {
    clearEnv();
    expect(await takeCooldown('t:c', 60_000)).toBeNull();
    const until = await takeCooldown('t:c', 60_000);
    expect(until).toBeInstanceOf(Date);
    await releaseCooldown('t:c');
    expect(await takeCooldown('t:c', 60_000)).toBeNull();
  });
});

describe('redis backend', () => {
  test('sends SET NX PX + INCR + PTTL as one pipeline and reads the count', async () => {
    clearEnv();
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
    const calls: { url: string; body: unknown }[] = [];
    let count = 0;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      count++;
      return new Response(JSON.stringify([{ result: count === 1 ? 'OK' : null }, { result: count }, { result: 30_000 }]));
    }) as typeof fetch;
    expect(rateLimitBackend()).toBe('redis');
    expect(await limit('agent:x:write', 1, 60_000)).toBeNull();
    expect(await limit('agent:x:write', 1, 60_000)).toBe(30);
    expect(calls[0].url).toBe('https://redis.example/pipeline');
    expect(calls[0].body).toEqual([['SET', 'beavii:rl:agent:x:write', 0, 'PX', 60_000, 'NX'], ['INCR', 'beavii:rl:agent:x:write'], ['PTTL', 'beavii:rl:agent:x:write']]);
  });

  test('falls back to memory when the backend is down', async () => {
    clearEnv();
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect(await limit('t:d', 1, 60_000)).toBeNull();
      expect(await limit('t:d', 1, 60_000)).not.toBeNull();
    } finally {
      console.warn = warn;
    }
  });
});

describe('supabase backend', () => {
  test('calls the rate_limit_hit RPC', async () => {
    clearEnv();
    process.env.SUPABASE_URL = 'https://db.example/';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc';
    let seen: { url: string; body: unknown } | null = null;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify([{ hits: 2, resets_at: new Date(Date.now() + 10_000).toISOString() }]));
    }) as typeof fetch;
    expect(rateLimitBackend()).toBe('supabase');
    expect(await limit('faucet:hourly', 1, 60_000)).toBe(10);
    expect(seen!).toEqual({ url: 'https://db.example/rest/v1/rpc/rate_limit_hit', body: { p_key: 'faucet:hourly', p_window_ms: 60_000 } });
  });
});
