'use client';

import { useEffect, useState } from 'react';
import { readContract } from 'wagmi/actions';
import type { Address } from 'viem';
import { STOCK_EXCHANGE_ADDRESS } from '@/lib/etf-shared';
import { exchangeAbi } from '@/lib/abis/client';
import { BASE_SEPOLIA_CHAIN_ID } from '@/config/base-sepolia';
import { wagmiConfig } from '@/config/reown';

/**
 * Lowercased addresses the StockExchange currently lists (an ITF can only hold these).
 * `null` while loading or if the read fails; callers then allow every stock and let the contract decide.
 */
export function useListedStocks() {
  const [listed, setListed] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (!STOCK_EXCHANGE_ADDRESS) return;
    let live = true;
    (readContract(wagmiConfig, {
      address: STOCK_EXCHANGE_ADDRESS as Address,
      abi: exchangeAbi,
      functionName: 'getListedTokens',
      chainId: BASE_SEPOLIA_CHAIN_ID,
    } as never) as Promise<readonly string[]>)
      .then((a) => live && setListed(new Set(a.map((x) => x.toLowerCase()))))
      .catch((e: unknown) => console.warn('Could not read listed stocks', e));
    return () => {
      live = false;
    };
  }, []);
  return listed;
}
