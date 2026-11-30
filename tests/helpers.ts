/** Shared helpers. Nothing here fakes anything: every helper talks to the real chain, server or filesystem. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import deployment from '../src/config/deployments/base-sepolia.json';

export const ROOT = path.resolve(import.meta.dir, '..');
export const DEP = deployment as typeof deployment & {
  factory: { address: string; implementation: string; protocolFeeBps: number; treasury: string };
  legacy: { factory: { address: string; implementation: string } }[];
};
export const BASE_URL = (process.env.TEST_BASE_URL || 'http://localhost:3111').replace(/\/$/, '');
export const RPC_URL = process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org';
export const ARTIFACTS = path.join(ROOT, 'tests', '.artifacts');

let provider: ethers.JsonRpcProvider | null = null;
export function rpc() {
  provider ??= new ethers.JsonRpcProvider(RPC_URL, { chainId: 84532, name: 'base-sepolia' }, { staticNetwork: true });
  return provider;
}

/** Retry a flaky public-RPC read (rate limits, 5xx) a few times. Never retries a revert. */
export async function retry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const code = (e as { code?: string }).code;
      if (code === 'CALL_EXCEPTION') throw e;
      await new Promise((r) => setTimeout(r, 750 * (i + 1)));
    }
  }
  throw last;
}

/** JSON request to the running app. Returns status, headers and parsed body (or text). */
export async function api(p: string, init: RequestInit & { json?: unknown } = {}) {
  const { json, ...rest } = init;
  const res = await fetch(`${BASE_URL}${p}`, {
    redirect: 'manual',
    ...rest,
    headers: { ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(rest.headers ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, body };
}

/** Compile contracts/*.sol with the same settings as scripts/compile-contracts.mjs, keeping runtime bytecode too. */
export function compileContracts() {
  const require = createRequire(import.meta.url);
  const solc = require('solc');
  const sources: Record<string, { content: string }> = {};
  for (const f of fs.readdirSync(path.join(ROOT, 'contracts')).filter((f) => f.endsWith('.sol'))) {
    sources[`contracts/${f}`] = { content: fs.readFileSync(path.join(ROOT, 'contracts', f), 'utf8') };
  }
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      evmVersion: 'cancun',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences'] } },
    },
  };
  const findImports = (p: string) => {
    for (const base of [path.join(ROOT, 'node_modules'), ROOT]) {
      const full = path.join(base, p);
      if (fs.existsSync(full)) return { contents: fs.readFileSync(full, 'utf8') };
    }
    return { error: `not found: ${p}` };
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  return out as {
    errors?: { severity: string; formattedMessage: string }[];
    contracts: Record<string, Record<string, {
      abi: unknown[];
      evm: { bytecode: { object: string }; deployedBytecode: { object: string; immutableReferences: Record<string, { start: number; length: number }[]> } };
    }>>;
  };
}

/** Drop the CBOR metadata tail (it hashes comments and paths, not behaviour). */
export function stripMetadata(hex: string) {
  const h = hex.replace(/^0x/, '');
  const len = parseInt(h.slice(-4), 16);
  return h.slice(0, h.length - (len + 2) * 2);
}

/** Zero the immutable slots so deployed code can be compared with the compiler's runtime template. */
export function maskImmutables(hex: string, refs: Record<string, { start: number; length: number }[]>) {
  const bytes = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  for (const list of Object.values(refs)) for (const { start, length } of list) bytes.fill(0, start, start + length);
  return bytes.toString('hex');
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
