import Image from 'next/image';
import { cn } from '@/lib/utils';

/** BAEVII logo on a white tile (the PNG has an opaque white background, so it needs one in dark mode). */
export function BrandMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <span
      className={cn('inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white ring-1 ring-black/5', className)}
      style={{ width: size, height: size }}
    >
      <Image src="/baevii-logo.png" alt="" width={size} height={size} className="h-[86%] w-[86%] object-contain" />
    </span>
  );
}

export function Wordmark({ className }: { className?: string }) {
  return <span className={cn('font-display text-[17px] font-semibold tracking-tight', className)}>BAEVII</span>;
}
