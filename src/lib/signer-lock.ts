/**
 * Cross-instance lock for the protocol agent key (price sync, rebalance, faucet, gas top-ups, options, asset import).
 *
 * withAgentSigner already serializes those inside one server instance, but on Vercel the cron, a faucet click and an
 * agent's gas top-up can land on different instances, read the same pending nonce and knock each other's transactions
 * out. This lock lives in the agent-accounts store (Supabase agent_once / Redis SET NX / local file), so it needs no
 * new table.
 *
 * - TTL 90 s, longer than any route's maxDuration (60 s): the platform kills a request before its lock can expire
 *   under it, so releasing never frees someone else's lock.
 * - A crashed holder's lock simply expires.
 * - Fails open: with no store configured, or the store unreachable, the work runs anyway (logged). The worst case is
 *   the old behaviour, a nonce clash that fails a transaction, never a stuck cron.
 */
import { agentStore, agentStoreBackend } from '@/lib/agent-accounts/store';

export const SIGNER_LOCK = 'lock:agent-signer';
export const SIGNER_LOCK_TTL_SEC = 90;
const DEFAULT_WAIT_MS = 30_000;

export class SignerBusyError extends Error {
  constructor() {
    super('The protocol agent is busy with another transaction. Try again in a minute.');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run `fn` holding the cross-instance signer lock, waiting up to `waitMs` for it. Throws SignerBusyError on timeout. */
export async function withSignerLock<T>(fn: () => Promise<T>, { waitMs = DEFAULT_WAIT_MS } = {}): Promise<T> {
  if (agentStoreBackend() === 'unconfigured') return fn();
  const store = agentStore();
  const deadline = Date.now() + waitMs;
  let held = false;
  for (let attempt = 0; ; attempt++) {
    try {
      held = await store.claimOnce(SIGNER_LOCK, SIGNER_LOCK_TTL_SEC);
    } catch (e) {
      console.warn('signer lock: store unreachable, running without the cross-instance lock', (e as Error)?.message);
      return fn();
    }
    if (held) break;
    if (Date.now() >= deadline) throw new SignerBusyError();
    // 250 ms, 500 ms, then ~1 s with jitter, so waiters don't retry in lockstep.
    await sleep(Math.min(1000, 250 * 2 ** attempt) + Math.random() * 250);
  }
  try {
    return await fn();
  } finally {
    await store.releaseOnce(SIGNER_LOCK).catch((e) => console.warn('signer lock: release failed (expires on its own)', (e as Error)?.message));
  }
}
