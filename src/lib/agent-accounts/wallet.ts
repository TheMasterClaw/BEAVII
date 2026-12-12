/**
 * Server-only: each agent account has its own wallet. Its key is derived as
 * HMAC-SHA256(AGENT_WALLET_SEED, "beavii-agent-wallet:v1:<agentId>"), so no private key is ever stored.
 * Losing the seed loses every agent wallet, and leaking it exposes them all; keep it out of git and backed up.
 */
import { createHmac } from 'node:crypto';
import { ethers } from 'ethers';
import { PaddedGasWallet, getBaseSepoliaProvider, getStockAgentSigner } from '@/lib/stock-vault';
import { withAgentSigner } from '@/lib/stock-agent';
import { cdpFaucetEnabled, cdpFaucetEth, isCdpFaucetLimit } from '@/lib/cdp';
import { limit, releaseCooldown, takeCooldown } from '@/lib/rate-limit';
import { ToolError } from '@/lib/agent-tools/core';

function seed() {
  const s = process.env.AGENT_WALLET_SEED ?? '';
  if (!/^(0x)?[0-9a-fA-F]{64,}$/.test(s)) {
    throw new Error('AGENT_WALLET_SEED is not set: generate one with `openssl rand -hex 32` and keep it secret');
  }
  return Buffer.from(s.replace(/^0x/, ''), 'hex');
}

export function agentWallet(agentId: string) {
  if (typeof window !== 'undefined') throw new Error('agentWallet is server-only');
  const pk = '0x' + createHmac('sha256', seed()).update(`beavii-agent-wallet:v1:${agentId}`).digest('hex');
  return new PaddedGasWallet(pk, getBaseSepoliaProvider());
}

/** One in-flight transaction sequence per agent wallet, so nonces never collide within this server. */
const locks = new Map<string, Promise<unknown>>();
export function withAgentLock<T>(address: string, fn: () => Promise<T>): Promise<T> {
  const key = address.toLowerCase();
  const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  locks.set(key, run.catch(() => undefined));
  return run;
}

// ---------------------------------------------------------------- testnet gas sponsorship
const MIN_GAS = ethers.parseEther(process.env.AGENT_GAS_MIN_ETH || '0.0003');
const TOP_UP = ethers.parseEther(process.env.AGENT_GAS_TOPUP_ETH || '0.001');
const TOPUP_COOLDOWN_MS = 10 * 60 * 1000;

// The sponsor is the protocol agent key, which also pushes prices. If it runs dry, prices go stale and every ITF's
// cash deposits/redemptions stop, so sponsorship never spends below SPONSOR_FLOOR and is capped per day.
// The per-wallet cooldown and the daily budget live in the shared rate-limit store (src/lib/rate-limit.ts): in
// process memory, every warm serverless instance (and every cold start) would get its own budget.
const SPONSOR_FLOOR = ethers.parseEther(process.env.AGENT_GAS_SPONSOR_FLOOR_ETH || '0.01');
const DAILY_BUDGET = ethers.parseEther(process.env.AGENT_GAS_DAILY_BUDGET_ETH || '0.02');
const DAILY_TOP_UPS = Number(DAILY_BUDGET / TOP_UP);
const DAY_MS = 24 * 60 * 60 * 1000;

export const gasSponsored = () => process.env.AGENT_GAS_SPONSOR !== 'off';

/**
 * ETH an agent wallet must keep when withdrawing ETH to its owner. With sponsorship on, the wallet keeps a full
 * top-up, so sponsored gas can't be withdrawn and then re-sponsored (the gas-drain loop); it can only be spent on gas.
 */
export const ethWithdrawReserve = () => (gasSponsored() ? MIN_GAS + TOP_UP : ethers.parseEther('0.0001'));

/**
 * Make sure the agent wallet can pay gas. With CDP configured, the CDP faucet tops it up; otherwise (or if CDP
 * refuses) the protocol key does (at most once per 10 min per
 * wallet, within a daily budget, never below the sponsor floor). Call it only once the action is known to be
 * possible. Set AGENT_GAS_SPONSOR=off to require owners to send ETH themselves.
 */
export async function ensureGas(address: string) {
  const provider = getBaseSepoliaProvider();
  const balance = await provider.getBalance(address);
  if (balance >= MIN_GAS) return null;
  const needEth = `ask the owner to send Base Sepolia ETH to ${address}`;
  if (!gasSponsored()) {
    throw new ToolError(`agent wallet ${address} needs Base Sepolia ETH for gas (has ${ethers.formatEther(balance)})`, 503);
  }
  const cooldownKey = `agent-gas:${address.toLowerCase()}`;
  if (await takeCooldown(cooldownKey, TOPUP_COOLDOWN_MS)) {
    throw new ToolError(`agent wallet is out of gas and was topped up recently; ${needEth}`, 503);
  }
  // Prefer the CDP faucet: it costs the protocol nothing and never touches the price-sync key. If CDP refuses
  // (limit reached, outage), fall through to the protocol-key top-up below, still holding this wallet's cooldown.
  if (cdpFaucetEnabled()) {
    try {
      return await cdpFaucetEth(address, MIN_GAS - balance);
    } catch (e) {
      console.warn(`CDP faucet top-up for ${address} failed${isCdpFaucetLimit(e) ? ' (limit reached)' : ''}; using protocol gas`, e);
    }
  }
  // A top-up that is refused or fails still counts against the day's budget: the shared store can't un-count, and
  // erring low is the safe side for the price-sync key.
  if (DAILY_TOP_UPS < 1 || (await limit('agent-gas:daily', DAILY_TOP_UPS, DAY_MS)) !== null) {
    await releaseCooldown(cooldownKey).catch(() => undefined);
    throw new ToolError(`gas sponsorship is used up for today; ${needEth}`, 503);
  }
  // The sponsor is the price-sync/faucet key: queue behind its other transactions so nonces never collide, and
  // check the floor inside the queue so concurrent top-ups can't all pass it at once.
  let sent = false;
  return withAgentSigner(async () => {
    const sponsor = getStockAgentSigner();
    if ((await provider.getBalance(sponsor.address)) - TOP_UP < SPONSOR_FLOOR) {
      throw new ToolError(`gas sponsorship is paused (protocol gas is low); ${needEth}`, 503);
    }
    const tx = await sponsor.sendTransaction({ to: address, value: TOP_UP });
    sent = true;
    await tx.wait();
    return tx.hash;
  }).catch(async (e) => {
    // Nothing was broadcast: give back this wallet's cooldown so it can retry once gas is available.
    if (!sent) await releaseCooldown(cooldownKey).catch(() => undefined);
    throw e;
  });
}
