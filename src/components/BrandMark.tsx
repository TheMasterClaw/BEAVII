import Image from 'next/image';
import { cn } from '@/lib/utils';

/** The beaver in ink, on a transparent background (public/baevii-mark.png). .logo-ink inverts it for the night edition. */
export function BrandMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <Image
      src="/baevii-mark.png"
      alt=""
      width={size}
      height={size}
      className={cn('logo-ink shrink-0 object-contain', className)}
      style={{ width: size, height: size }}
    />
  );
}

export function Wordmark({ className }: { className?: string }) {
  return <span className={cn('font-display text-2xl leading-none tracking-tight', className)}>BEAVII</span>;
}
