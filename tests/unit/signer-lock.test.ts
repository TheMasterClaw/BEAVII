/** Cross-instance agent signer lock, on the local file store (no env loaded, see tests/setup.ts). */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beavii-unit-signer-lock-'));
process.chdir(tmp);

const { agentStore, agentStoreBackend } = await import('@/lib/agent-accounts/store');
const { SIGNER_LOCK, SIGNER_LOCK_TTL_SEC, SignerBusyError, withSignerLock } = await import('@/lib/signer-lock');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('withSignerLock', () => {
  test('runs against the file store and frees the lock afterwards', async () => {
    expect(agentStoreBackend()).toBe('file');
    expect(await withSignerLock(async () => 42)).toBe(42);
    // Free again: a fresh claim succeeds (then clean up).
    expect(await agentStore().claimOnce(SIGNER_LOCK, SIGNER_LOCK_TTL_SEC)).toBe(true);
    await agentStore().releaseOnce(SIGNER_LOCK);
  });

  test('a second holder waits until the first releases, so the critical sections never overlap', async () => {
    const log: string[] = [];
    const job = (name: string, ms: number) =>
      withSignerLock(async () => {
        log.push(`${name}:start`);
        await sleep(ms);
        log.push(`${name}:end`);
      });
    await Promise.all([job('a', 300), sleep(20).then(() => job('b', 10))]);
    expect(log).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
  });

  test('gives up with SignerBusyError after waitMs while another instance holds the lock', async () => {
    // Simulate another instance holding it.
    expect(await agentStore().claimOnce(SIGNER_LOCK, SIGNER_LOCK_TTL_SEC)).toBe(true);
    let ran = false;
    const t0 = Date.now();
    await expect(withSignerLock(async () => (ran = true), { waitMs: 400 })).rejects.toBeInstanceOf(SignerBusyError);
    expect(ran).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400);
    await agentStore().releaseOnce(SIGNER_LOCK);
  });

  test('releases the lock when the work throws', async () => {
    await expect(
      withSignerLock(async () => {
        throw new Error('tx reverted');
      }),
    ).rejects.toThrow('tx reverted');
    expect(await withSignerLock(async () => 'next')).toBe('next');
  });

  test('releaseOnce on a value that is not held is a no-op', async () => {
    await agentStore().releaseOnce('never-claimed');
    expect(await agentStore().claimOnce('never-claimed', 60)).toBe(true);
  });
});
