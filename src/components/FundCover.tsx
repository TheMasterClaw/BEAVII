import Image from 'next/image';
import { cn } from '@/lib/utils';

/** Cover art for ITFs. Each fund gets one deterministically from its address, like a magazine issue. */
export const COVER_ART = [
  { src: '/snail.png', title: 'Brass snail' },
  { src: '/donut.png', title: 'Molten donut' },
  { src: '/jellyfish.png', title: 'City jellyfish' },
  { src: '/cassette.png', title: 'Storm cassette' },
  { src: '/coffee.png', title: 'Galaxy coffee' },
  { src: '/cactus.png', title: 'DJ cactus' },
  { src: '/tornado.png', title: 'Disco tornado' },
  { src: '/sandwave.png', title: 'Sand wave' },
  { src: '/jellowchurch.png', title: 'Jelly chapel' },
  { src: '/giraffehorn.png', title: 'Brass giraffe' },
  { src: '/ice.png', title: 'Melting popsicle' },
  { src: '/flower.png', title: 'Glass lotus' },
] as const;

export function coverFor(address: string) {
  let h = 0;
  for (const c of address.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COVER_ART[h % COVER_ART.length];
}

/** Square framed artwork with an optional issue label in the corner. */
export function FundCover({
  address,
  label,
  className,
  sizes = '(min-width: 1024px) 33vw, 100vw',
  priority,
}: {
  address: string;
  label?: string;
  className?: string;
  sizes?: string;
  priority?: boolean;
}) {
  const art = coverFor(address);
  return (
    <div className={cn('relative aspect-square overflow-hidden rounded-sm bg-secondary ring-1 ring-foreground/10', className)}>
      <Image src={art.src} alt={`${art.title}, cover art`} fill sizes={sizes} priority={priority} className="object-cover" />
      {label && (
        <span className="absolute left-2 top-2 rounded-sm bg-paper/90 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-foreground backdrop-blur">
          {label}
        </span>
      )}
    </div>
  );
}
