'use client';

import { useCallback } from 'react';
import { encodeFunctionData, type Abi, type Address, type Hex, type TransactionReceipt } from 'viem';
import { useAppKit } from '@reown/appkit/react';
import { useConnection, useSwitchChain } from 'wagmi';
import {
  estimateGas,
  readContract,
  sendTransaction,
  signMessage as signWalletMessage,
  simulateContract,
  waitForTransactionReceipt,
  writeContract,
} from 'wagmi/actions';
import { BASE_SEPOLIA_CHAIN_ID } from '@/config/base-sepolia';
import { wagmiConfig } from '@/config/reown';
import { BUILDER_DATA_SUFFIX } from '@/config/builder-code';

export interface ContractCall {
  address: string;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
  /** msg.sender for read(): lets it dry-run a state-changing call and return its result. */
  account?: string;
}

const chainId = BASE_SEPOLIA_CHAIN_ID;

/** Wait for a mined transaction; like ethers' tx.wait(), a reverted transaction throws. */
async function confirm(hash: Hex): Promise<TransactionReceipt> {
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
  if (receipt.status !== 'success') throw new Error(`Transaction ${hash} reverted`);
  reportActivity(hash);
  return receipt;
}

/**
 * Tell the server about a confirmed transaction so ITF activity feeds update right away. The server reads the
 * receipt from the chain itself and ignores transactions that touched no ITF. Fire and forget.
 */
function reportActivity(hash: Hex) {
  fetch('/api/activity', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tx: hash }), keepalive: true }).catch(
    () => undefined,
  );
}

/**
 * Account connected through Reown AppKit (any wallet, email or social login) on Base Sepolia,
 * with connect / switch-network and viem-based contract read / write helpers (no ethers in the browser).
 */
export function useInjectedWallet() {
  const { open } = useAppKit();
  const { address, chainId: connectedChainId } = useConnection();
  const { mutateAsync: switchChain } = useSwitchChain();

  const account = address ? address.toLowerCase() : '';
  const currentChainId = address ? connectedChainId ?? null : null;

  const ensureBaseSepolia = useCallback(async () => {
    if (!address) throw new Error('Log in first.');
    if (connectedChainId !== BASE_SEPOLIA_CHAIN_ID) await switchChain({ chainId: BASE_SEPOLIA_CHAIN_ID });
    return address;
  }, [address, connectedChainId, switchChain]);

  const connect = useCallback(async () => {
    await open();
  }, [open]);

  /** View call on Base Sepolia. */
  const read = useCallback(
    <T = unknown>(call: ContractCall) =>
      readContract(wagmiConfig, { ...call, address: call.address as Address, chainId } as never) as Promise<T>,
    [],
  );

  /**
   * Simulate, send and wait for a contract write. Simulating first surfaces decoded custom errors
   * (StalePrice, BadWeights, ...) before the wallet prompt, as ethers' gas estimation did.
   */
  const write = useCallback(
    async (call: ContractCall & { value?: bigint }) => {
      const from = await ensureBaseSepolia();
      const { request } = await simulateContract(wagmiConfig, {
        ...call,
        address: call.address as Address,
        account: from,
        chainId,
      } as never);
      // Explicit gas with headroom: vault calls nest B-20 precompile calls that only get 63/64 of the remaining gas,
      // so a wallet's bare estimate can run out onchain. Same padding as padGasLimit() in @/lib/stock-vault.
      const estimate = await estimateGas(wagmiConfig, {
        account: from,
        to: call.address as Address,
        data: (encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args } as never) +
          BUILDER_DATA_SUFFIX.slice(2)) as Hex,
        value: call.value,
        chainId,
      } as never);
      const gas = (estimate * BigInt(13)) / BigInt(10) + BigInt(20_000);
      // Credit the transaction to our Base Builder Code (ERC-8021 calldata suffix).
      return confirm(await writeContract(wagmiConfig, { ...(request as object), gas, dataSuffix: BUILDER_DATA_SUFFIX } as never));
    },
    [ensureBaseSepolia],
  );

  /** Send native ETH and wait for it to be mined. */
  const sendEth = useCallback(
    async (to: string, value: bigint) => {
      await ensureBaseSepolia();
      return confirm(await sendTransaction(wagmiConfig, { to: to as Address, value, chainId }));
    },
    [ensureBaseSepolia],
  );

  /** EIP-191 personal_sign from the connected account. */
  const signMessage = useCallback(
    async (message: string) => {
      const from = await ensureBaseSepolia();
      return signWalletMessage(wagmiConfig, { account: from, message });
    },
    [ensureBaseSepolia],
  );

  const wrongChain = Boolean(account && currentChainId !== null && currentChainId !== BASE_SEPOLIA_CHAIN_ID);
  return { account, chainId: currentChainId, wrongChain, connect, ensureBaseSepolia, read, write, sendEth, signMessage };
}

type WalkableError = { name?: string; data?: { errorName?: string }; signature?: string };

/** Short, human-readable message from a viem / ethers / wallet error. */
export function txErrorMessage(e: unknown) {
  const err = e as {
    reason?: string;
    shortMessage?: string;
    message?: string;
    revert?: { name?: string };
    info?: { error?: { message?: string } };
    walk?: (fn: (e: unknown) => boolean) => unknown;
  };
  // viem wraps a decoded custom error in ContractFunctionRevertedError somewhere down the cause chain
  const reverted = err.walk?.((c) => (c as WalkableError)?.name === 'ContractFunctionRevertedError') as WalkableError | undefined;
  const name = err.revert?.name ?? reverted?.data?.errorName;
  if (name && CONTRACT_ERRORS[name]) return CONTRACT_ERRORS[name];
  if (name) return name;
  // Reverts from the B-20 token itself aren't in the vault/desk ABIs, so viem only has the raw selector.
  const tokenError = reverted?.signature && TOKEN_ERRORS[reverted.signature.toLowerCase()];
  if (tokenError) return tokenError;
  // ethers "could not coalesce error" / UNKNOWN_ERROR wraps the wallet's original error in `.error`.
  const inner = innerWalletMessage(e);
  if (inner) {
    if (/user (rejected|denied)|rejected the request|action_rejected/i.test(inner)) return 'You rejected the request in your wallet.';
    if (/insufficient funds|exceeds the balance/i.test(inner)) return 'Not enough Base Sepolia ETH for gas. Get some from the faucet and try again.';
  }
  const top = err.reason ?? err.shortMessage ?? err.info?.error?.message ?? err.message;
  if (inner && (!top || /could not coalesce|unknown error/i.test(top))) return inner;
  return top ?? 'Transaction failed';
}

/** Digs the most specific message out of nested wallet / viem / ethers errors. */
function innerWalletMessage(e: unknown, depth = 0): string | undefined {
  if (!e || typeof e !== 'object' || depth > 5) return undefined;
  const o = e as { error?: unknown; cause?: unknown; details?: string; shortMessage?: string; message?: string; data?: { message?: string } };
  const deeper = innerWalletMessage(o.error, depth + 1) ?? innerWalletMessage(o.cause, depth + 1);
  if (deeper) return deeper;
  if (depth === 0) return undefined;
  return o.details ?? o.data?.message ?? o.shortMessage ?? o.message;
}

/** B-20 token custom errors by selector. */
const TOKEN_ERRORS: Record<string, string> = {
  '0xdb42144d': 'Not enough tokens in your wallet for this amount.', // InsufficientBalance(address,uint256,uint256)
  '0x192b9e4e': 'The token approval is lower than this amount. Try again to approve it.', // InsufficientAllowance(address,uint256,uint256)
};

const CONTRACT_ERRORS: Record<string, string> = {
  StalePrice: 'A stock price in this ITF is out of date. The protocol agent refreshes prices on a schedule; try again later, or sell for the stock tokens now.',
  BadWeights: 'Weights must add up to exactly 100%.',
  FeeTooHigh: 'A fee is above the limit (5%/yr management, 1% entry, 1% exit).',
  FeesNotReady: 'The fee change is still in its 3-day waiting period.',
  FeesExpired: 'This fee change was not applied within 7 days of becoming ready and has lapsed. The manager must schedule it again.',
  UnsupportedToken: 'One of the stocks is not listed on the exchange.',
  TooManyAssets: 'An ITF can hold at most 20 stocks.',
  BadName: 'Name must be 1–64 characters and symbol 1–12 characters.',
  Slippage: 'The price moved past your minimum. Try again.',
  NotAgent: 'Only the manager or an authorized agent can do this.',
  OwnableUnauthorizedAccount: 'Only the ITF manager can do this.',
  EnforcedPause: 'This ITF is paused. You can still sell for the stock tokens.',
  ZeroAmount: 'Amount is too small.',
  NotListed: 'This token is not listed on the exchange.',
};
