'use client';

import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

/**
 * GET a BEAVII JSON route through React Query (the client lives in ReownProvider).
 *
 * Why not fetch + setInterval: the same URL is fetched once no matter how many components ask for it, polling stops
 * while the tab is hidden, and data refreshes when the user comes back to the tab. Oracle prices move at most once a minute
 * and NAV only moves on a sync or a deposit/redeem, so a minute of staleness is fine; after a wallet transaction call
 * `refresh()` (or `useInvalidateApi()`) to read the new state right away.
 *
 * `url: null` disables the query (e.g. no wallet connected yet).
 */
export function useApi<T>(url: string | null, { refetchInterval, staleTime = 30_000 }: { refetchInterval?: number; staleTime?: number } = {}) {
  const query = useQuery<T, Error>({
    queryKey: ['api', url],
    // No abort signal on purpose: React Query cancels a query whose signal was read when its last observer
    // unmounts, and the dashboard remounts during hydration, which turned one load into three requests.
    queryFn: async () => {
      const res = await fetch(url!, { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error || `Request failed (${res.status})`);
      return body as T;
    },
    enabled: url !== null,
    staleTime,
    refetchInterval,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const { refetch } = query;
  /** Re-read now. Resolves when the new data is in (errors land on `error`, never reject). */
  const refresh = useCallback(async () => {
    await refetch();
  }, [refetch]);
  return { ...query, refresh };
}

/** Mark every cached /api read whose URL starts with one of `prefixes` stale and refetch the ones on screen. */
export function useInvalidateApi() {
  const qc = useQueryClient();
  return useCallback(
    (...prefixes: string[]) =>
      qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'api' && typeof q.queryKey[1] === 'string' && prefixes.some((p) => (q.queryKey[1] as string).startsWith(p)),
      }),
    [qc],
  );
}
