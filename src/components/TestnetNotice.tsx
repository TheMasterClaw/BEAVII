import Link from 'next/link';
import { TriangleAlert } from 'lucide-react';

/** Site-wide notice: testnet demo, valueless tokens, not an offer or advice. */
export function TestnetNotice() {
  return (
    <div
      role="note"
      className="border-b border-amber-500/20 bg-amber-500/[0.07] px-4 py-2 text-center text-xs leading-relaxed text-amber-900 dark:text-amber-200/90"
    >
      <TriangleAlert className="mr-1.5 inline h-3.5 w-3.5 -translate-y-px" aria-hidden="true" />
      <strong className="font-semibold">Testnet demo.</strong> Every token here is on Base Sepolia and has no value. Test
      stocks are simulated mirrors, not shares, and are not issued by or affiliated with Coinbase, Base or the listed
      companies. ITFs are not registered funds. Nothing here is an offer or investment advice.{' '}
      <Link href="/terms" className="underline underline-offset-2">
        Terms
      </Link>
    </div>
  );
}
