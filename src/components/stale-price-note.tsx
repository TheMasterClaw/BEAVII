import { AlertTriangle } from 'lucide-react';
import { STALE_PRICE_SEC, formatAge } from '@/lib/utils';

/**
 * The agent pushes onchain prices once a day (cron, 21:15 UTC), so anything past ~26 h means a run failed or a price
 * was held back (oversized move, sources disagreeing, or outside the PriceGuard band). Buys and redeems still use
 * these prices until the next sync, so say so where people trade.
 */
export { STALE_PRICE_SEC };

export function StalePriceNote({ ageSec }: { ageSec: number | null | undefined }) {
  if (ageSec == null || ageSec <= STALE_PRICE_SEC) return null;
  return (
    <p role="status" className="mt-2 flex items-start gap-1.5 text-sm text-amber-600 dark:text-amber-400">
      <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      <span>
        Some prices haven&apos;t synced in {formatAge(ageSec)}. Buys and redeems still use them until the next daily sync.
      </span>
    </p>
  );
}
