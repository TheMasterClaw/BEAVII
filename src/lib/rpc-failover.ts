/**
 * A JsonRpcProvider that sends everything to one primary node and only moves a request to a fallback URL when the
 * primary fails at the transport level (unreachable, timeout, 5xx, or 429 after ethers' own retries).
 *
 * Why not ethers' FallbackProvider: it spreads reads across nodes, so the agent key could read a `pending` nonce from
 * a node that hasn't seen its last transaction yet. Here one node answers everything until it is actually down.
 * JSON-RPC errors (reverts, bad params) come back as results, never as transport failures, so they are never retried.
 * Re-sending a signed transaction to a second node is harmless: same bytes, same hash.
 */
import { ethers } from 'ethers';

/** Failovers since this server instance started, for /admin. */
export const rpcFailoverStats = { count: 0, lastAt: 0, lastError: '' };

// ethers' own codes, plus the raw system errors its Node transport passes through when a host is down or unknown.
const TRANSPORT_CODES = new Set([
  'SERVER_ERROR',
  'TIMEOUT',
  'NETWORK_ERROR',
  'UNKNOWN_ERROR',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const isTransportError = (e: unknown) => TRANSPORT_CODES.has((e as { code?: string })?.code ?? '') || e instanceof TypeError; // fetch() throws TypeError when the host is unreachable

export class FailoverJsonRpcProvider extends ethers.JsonRpcProvider {
  constructor(
    primary: string,
    private readonly fallbacks: string[],
    network: ethers.Networkish,
    options?: ethers.JsonRpcApiProviderOptions,
  ) {
    super(primary, network, options);
  }

  override async _send(payload: ethers.JsonRpcPayload | ethers.JsonRpcPayload[]): Promise<ethers.JsonRpcResult[]> {
    let lastError: unknown;
    try {
      return await super._send(payload);
    } catch (e) {
      if (!this.fallbacks.length || !isTransportError(e)) throw e;
      lastError = e;
    }
    for (const url of this.fallbacks) {
      try {
        const req = new ethers.FetchRequest(url);
        req.body = JSON.stringify(payload);
        req.setHeader('content-type', 'application/json');
        const res = await req.send();
        res.assertOk();
        const body = res.bodyJson;
        rpcFailoverStats.count++;
        rpcFailoverStats.lastAt = Date.now();
        rpcFailoverStats.lastError = String((lastError as Error)?.message ?? lastError).slice(0, 200);
        return Array.isArray(body) ? body : [body];
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError;
  }
}

/** Fallback URLs: BASE_SEPOLIA_RPC_FALLBACK_URLS (comma separated), then `publicUrl` when the primary is a private one. */
export function fallbackRpcUrls(primary: string, publicUrl: string, env = process.env.BASE_SEPOLIA_RPC_FALLBACK_URLS): string[] {
  const list = (env ?? '').split(',').map((u) => u.trim()).filter(Boolean);
  if (primary !== publicUrl) list.push(publicUrl);
  return [...new Set(list)].filter((u) => u !== primary);
}

/** Origin only, for logs and /admin (RPC URLs often carry an API key in the path or query). */
export const rpcHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid url';
  }
};
