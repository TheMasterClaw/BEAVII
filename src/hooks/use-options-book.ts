'use client';

import { useCallback, useEffect, useState } from 'react';
import type { BookFees, BookOrder } from '@/lib/options-combo';

export interface BookSeries {
  id: string;
  underlying: string;
  testSymbol: string | null;
  decimals: number;
  expiry: number;
  isCall: boolean;
  strike: number;
  settled: boolean;
  settlementPrice: number | null;
  openInterest: string;
}

export interface BookPosition {
  seriesId: string;
  long: string;
  short: string;
  /** Short written as a spread against `spreadHedgeId`. */
  spreadShort: string;
  spreadHedgeId: string | null;
  cashFlowUsd: number;
}

export interface BookResponse {
  deployed: boolean;
  address: string | null;
  hint?: string;
  error?: string;
  fees: BookFees;
  feesCollectedUsd?: number;
  series: BookSeries[];
  orders: BookOrder[];
  user: null | { cash: number; stockBalances: Record<string, number>; positions: BookPosition[] };
}

/** /api/options/book for the connected account, refreshed every 30s and whenever `refreshKey` changes. */
export function useOptionsBook(account: string, refreshKey: number) {
  const [book, setBook] = useState<BookResponse | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/options/book${account ? `?address=${account}` : ''}`, { cache: 'no-store' });
      setBook(await res.json());
    } catch {
      /* the page shows connection errors */
    }
  }, [account]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load, refreshKey]);
  return book;
}
