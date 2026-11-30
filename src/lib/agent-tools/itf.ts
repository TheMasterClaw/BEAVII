/**
 * Agent tools for launching and running ITFs (ETFFactory + StockBasketVault) from an agent's own wallet.
 *
 * An ITF an agent creates is managed by the agent wallet, but its fee income goes to the owner by default, and the
 * only addresses an agent can route value to are itself and its owner (fee recipient, manager handover).
 */
import { ethers } from 'ethers';
import { findStock } from '@/config/base-sepolia';
import { FACTORY_DEPLOYED, FEE_LIMITS, getEtfFactory, getEtfVault, readEtfDetail, type EtfFees } from '@/lib/etf';
import { invalidateEtfCache } from '@/lib/etf-cache';
import { ensureGas, withAgentLock } from '@/lib/agent-accounts/wallet';
import { ToolError, etfArg, findEvent, send, type AgentContext, type AgentTool, type Args } from './core';

/** ITFs one agent wallet may launch (spam guard; the owner can always launch more from the dashboard). */
export const MAX_ETFS_PER_AGENT = 5;

const ETF = { type: 'string', description: 'ITF vault address (from list_etfs or create_etf)' };
const WEIGHTS = {
  type: 'object',
  description: 'Stock symbol → target weight in bps, e.g. {"NVDAc": 4000, "MSFTc": 3000, "GOOGLc": 3000}. Must total 10000.',
  additionalProperties: { type: 'integer', minimum: 0, maximum: 10000 },
};
const FEES = {
  type: 'object',
  description: `Basis points. managementFeeBps per year (max ${FEE_LIMITS.managementBps}), entryFeeBps (max ${FEE_LIMITS.entryBps}), exitFeeBps (max ${FEE_LIMITS.exitBps}).`,
  properties: {
    managementFeeBps: { type: 'integer', minimum: 0, maximum: FEE_LIMITS.managementBps },
    entryFeeBps: { type: 'integer', minimum: 0, maximum: FEE_LIMITS.entryBps },
    exitFeeBps: { type: 'integer', minimum: 0, maximum: FEE_LIMITS.exitBps },
  },
  additionalProperties: false,
};
const RECIPIENT = { type: 'string', enum: ['owner', 'agent'], description: 'Who receives the manager fees (default owner)' };

const refresh = () => {
  try {
    invalidateEtfCache();
  } catch {
    // outside a request scope (tests/scripts): nothing cached to drop
  }
};

/** Parse a weights map into token addresses + bps. Zero weights are dropped (they mean "not in the basket"). */
export function parseWeights(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('weights must map stock symbols to bps');
  const entries = Object.entries(raw as Record<string, unknown>).map(([sym, w]) => [sym, Number(w)] as const);
  const bad = entries.filter(([, w]) => !Number.isInteger(w) || w < 0 || w > 10_000).map(([s]) => s);
  if (bad.length) throw new ToolError(`weights must be whole bps between 0 and 10000 (bad: ${bad.join(', ')})`);
  const kept = entries.filter(([, w]) => w > 0);
  if (!kept.length) throw new ToolError('weights is empty');
  if (kept.length > FEE_LIMITS.maxAssets) throw new ToolError(`an ITF holds at most ${FEE_LIMITS.maxAssets} stocks`);
  const unknown: string[] = [];
  const rows = kept.map(([sym, w]) => {
    const s = findStock(sym);
    if (!s?.address) unknown.push(sym);
    return { symbol: s?.symbol ?? sym, address: s?.address ? ethers.getAddress(s.address) : '', bps: w };
  });
  if (unknown.length) throw new ToolError(`unknown stocks: ${unknown.join(', ')} (see get_stock_market)`);
  if (new Set(rows.map((r) => r.address)).size !== rows.length) throw new ToolError('a stock is listed twice');
  const total = rows.reduce((t, r) => t + r.bps, 0);
  if (total !== 10_000) throw new ToolError(`weights total ${total} bps; they must total exactly 10000`);
  return rows;
}

export function parseFees(raw: unknown, fallback: EtfFees = { managementFeeBps: 0, entryFeeBps: 0, exitFeeBps: 0 }): EtfFees {
  if (raw == null) return fallback;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('fees must be an object of bps');
  const f = raw as Record<string, unknown>;
  const pick = (k: keyof EtfFees, max: number) => {
    const v = f[k] == null ? fallback[k] : Number(f[k]);
    if (!Number.isInteger(v) || v < 0 || v > max) throw new ToolError(`${k} must be whole bps from 0 to ${max}`);
    return v;
  };
  return {
    managementFeeBps: pick('managementFeeBps', FEE_LIMITS.managementBps),
    entryFeeBps: pick('entryFeeBps', FEE_LIMITS.entryBps),
    exitFeeBps: pick('exitFeeBps', FEE_LIMITS.exitBps),
  };
}

const recipientOf = (ctx: AgentContext, v: unknown) => (v === 'agent' ? ctx.wallet.address : ethers.getAddress(ctx.rec.owner));

async function managedVault(ctx: AgentContext, etfRaw: unknown) {
  const etf = await etfArg(etfRaw);
  const vault = getEtfVault(etf, ctx.wallet);
  if ((await vault.owner()).toLowerCase() !== ctx.wallet.address.toLowerCase()) {
    throw new ToolError('you do not manage this ITF (create one with create_etf, or have its manager transfer it to your wallet)', 403);
  }
  return { etf, vault };
}

export const ITF_TOOLS: AgentTool[] = [
  {
    name: 'create_etf',
    description:
      'Launch a new ITF (tokenized stock basket) managed by your wallet. You pick the stocks, target weights and fees; fee income ' +
      `goes to your owner unless feeRecipient is "agent". At most ${MAX_ETFS_PER_AGENT} ITFs per agent. Seed it afterwards with buy_etf.`,
    kind: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 64 },
        symbol: { type: 'string', minLength: 1, maxLength: 12, description: 'Ticker, letters/numbers, e.g. "bAI"' },
        description: { type: 'string', maxLength: 280 },
        weights: WEIGHTS,
        fees: FEES,
        feeRecipient: RECIPIENT,
      },
      required: ['name', 'symbol', 'weights'],
      additionalProperties: false,
    },
    run: async (a, ctx) => {
      if (!FACTORY_DEPLOYED) throw new ToolError('the ITF factory is not deployed', 503);
      const name = String(a.name ?? '').trim();
      const symbol = String(a.symbol ?? '').trim();
      const description = String(a.description ?? '').trim();
      if (!name || name.length > 64) throw new ToolError('name must be 1-64 characters');
      if (!/^[A-Za-z0-9.-]{1,12}$/.test(symbol)) throw new ToolError('symbol must be 1-12 letters, numbers, . or -');
      if (description.length > 280) throw new ToolError('description is at most 280 characters');
      const rows = parseWeights(a.weights);
      const fees = parseFees(a.fees);
      const me = ctx.wallet.address;
      const factory = getEtfFactory(ctx.wallet);
      const mine: string[] = await factory.etfsOf(me);
      if (mine.length >= MAX_ETFS_PER_AGENT) throw new ToolError(`this agent already launched ${mine.length} ITFs (max ${MAX_ETFS_PER_AGENT})`, 403);
      return withAgentLock(me, async () => {
        const gasTopUp = await ensureGas(me);
        const r = await send(
          factory.createETF({
            name,
            symbol,
            description,
            feeRecipient: recipientOf(ctx, a.feeRecipient),
            tokens: rows.map((w) => w.address),
            weights: rows.map((w) => BigInt(w.bps)),
            fees,
          }),
        );
        const etf = findEvent(r, await factory.getAddress(), factory.interface, 'ETFCreated').args.vault as string;
        refresh();
        return {
          etf,
          name,
          symbol,
          manager: me,
          feeRecipient: a.feeRecipient === 'agent' ? 'agent' : 'owner',
          weights: Object.fromEntries(rows.map((w) => [w.symbol, w.bps])),
          fees,
          txHash: r.hash,
          gasTopUp,
          next: 'Seed it with buy_etf (it has no shares yet), then check get_etf.',
        };
      });
    },
  },
  {
    name: 'set_etf_basket',
    description:
      'Replace the whole basket of an ITF you manage: stocks not in `weights` are removed, new ones are added, and target weights ' +
      'are set (must total 10000). Rebalances right after unless rebalance is false.',
    kind: 'write',
    inputSchema: {
      type: 'object',
      properties: { etf: ETF, weights: WEIGHTS, rebalance: { type: 'boolean', default: true } },
      required: ['etf', 'weights'],
      additionalProperties: false,
    },
    run: async (a, ctx) => {
      const rows = parseWeights(a.weights);
      const { etf, vault } = await managedVault(ctx, a.etf);
      const me = ctx.wallet.address;
      const current = new Set(((await vault.getActiveAssets()) as string[]).map((t) => ethers.getAddress(t)));
      const wanted = new Set(rows.map((r) => r.address));
      const add = rows.filter((r) => !current.has(r.address));
      const remove = [...current].filter((t) => !wanted.has(t));
      return withAgentLock(me, async () => {
        const gasTopUp = await ensureGas(me);
        const txs: Record<string, string> = {};
        // Add at weight 0 first (the total may not exceed 10000 mid-way), drop the rest, then set the final weights.
        for (const r of add) txs[`add_${r.symbol}`] = (await send(vault.addAsset(r.address, BigInt(0)))).hash;
        for (const t of remove) txs[`remove_${findStock(t)?.symbol ?? t}`] = (await send(vault.removeAsset(t))).hash;
        txs.setWeights = (await send(vault.setWeights(rows.map((r) => r.address), rows.map((r) => BigInt(r.bps))))).hash;
        if (a.rebalance !== false) txs.rebalance = (await send(vault.rebalance())).hash;
        refresh();
        return {
          etf,
          added: add.map((r) => r.symbol),
          removed: remove.map((t) => findStock(t)?.symbol ?? t),
          weights: Object.fromEntries(rows.map((r) => [r.symbol, r.bps])),
          rebalanced: a.rebalance !== false,
          txs,
          gasTopUp,
        };
      });
    },
  },
  {
    name: 'configure_etf',
    description:
      'Change settings of an ITF you manage. fees: lower fees apply at once, increases are queued for 3 days (holders can exit) and ' +
      'then need applyPendingFees: true (within 7 days). feeRecipient: "owner" or "agent". description. paused: stop/resume deposits, ' +
      'cash redemptions and rebalancing (in-kind exits stay open). rebalancer: allow or revoke a bot address that may call rebalance.',
    kind: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        etf: ETF,
        fees: FEES,
        applyPendingFees: { type: 'boolean' },
        feeRecipient: RECIPIENT,
        description: { type: 'string', maxLength: 280 },
        paused: { type: 'boolean' },
        rebalancer: {
          type: 'object',
          properties: { address: { type: 'string' }, allowed: { type: 'boolean' } },
          required: ['address', 'allowed'],
          additionalProperties: false,
        },
      },
      required: ['etf'],
      additionalProperties: false,
    },
    run: async (a, ctx) => {
      const changes = ['fees', 'applyPendingFees', 'feeRecipient', 'description', 'paused', 'rebalancer'].filter((k) => a[k] !== undefined);
      if (!changes.length) throw new ToolError('nothing to change: pass fees, applyPendingFees, feeRecipient, description, paused or rebalancer');
      const { etf, vault } = await managedVault(ctx, a.etf);
      const me = ctx.wallet.address;
      const current = await readEtfDetail(etf);
      const fees = a.fees !== undefined ? parseFees(a.fees, current.fees) : null;
      const description = a.description !== undefined ? String(a.description).trim() : null;
      if (description !== null && description.length > 280) throw new ToolError('description is at most 280 characters');
      const reb = a.rebalancer as { address?: string; allowed?: boolean } | undefined;
      if (reb && !ethers.isAddress(reb.address ?? '')) throw new ToolError('rebalancer.address must be a 0x address');
      return withAgentLock(me, async () => {
        const gasTopUp = await ensureGas(me);
        const txs: Record<string, string> = {};
        if (fees) txs.setFees = (await send(vault.setFees(fees))).hash;
        if (a.applyPendingFees === true) txs.applyPendingFees = (await send(vault.applyPendingFees())).hash;
        if (a.feeRecipient !== undefined) {
          const to = recipientOf(ctx, a.feeRecipient);
          if (to.toLowerCase() !== current.feeRecipient.toLowerCase()) txs.setFeeRecipient = (await send(vault.setFeeRecipient(to))).hash;
        }
        if (description !== null) txs.setDescription = (await send(vault.setDescription(description))).hash;
        if (typeof a.paused === 'boolean' && a.paused !== current.paused) {
          txs[a.paused ? 'pause' : 'unpause'] = (await send(a.paused ? vault.emergencyPause() : vault.emergencyUnpause())).hash;
        }
        if (reb) txs.setAgentAuthorization = (await send(vault.setAgentAuthorization(ethers.getAddress(reb.address!), Boolean(reb.allowed)))).hash;
        refresh();
        const after = await readEtfDetail(etf);
        return {
          etf,
          fees: after.fees,
          pendingFees: after.pendingFeesEta ? { ...after.pendingFees, appliesAfter: new Date(after.pendingFeesEta * 1000).toISOString() } : null,
          feeRecipient: after.feeRecipient,
          paused: after.paused,
          description: after.description,
          txs,
          gasTopUp,
        };
      });
    },
  },
  {
    name: 'transfer_etf_to_owner',
    description:
      'Hand the manager role of an ITF you manage to your owner (irreversible for you). Fee income is redirected to the owner first ' +
      'if it was going to you.',
    kind: 'write',
    inputSchema: { type: 'object', properties: { etf: ETF }, required: ['etf'], additionalProperties: false },
    run: async (a, ctx) => {
      const { etf, vault } = await managedVault(ctx, a.etf);
      const me = ctx.wallet.address;
      const owner = ethers.getAddress(ctx.rec.owner);
      return withAgentLock(me, async () => {
        const gasTopUp = await ensureGas(me);
        const txs: Record<string, string> = {};
        if (((await vault.feeRecipient()) as string).toLowerCase() === me.toLowerCase()) {
          txs.setFeeRecipient = (await send(vault.setFeeRecipient(owner))).hash;
        }
        txs.transferOwnership = (await send(vault.transferOwnership(owner))).hash;
        refresh();
        return { etf, newManager: owner, txs, gasTopUp };
      });
    },
  },
];

export type { Args };
