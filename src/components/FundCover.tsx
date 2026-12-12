import Image from 'next/image';
import { cn } from '@/lib/utils';

/** Cover art for ITFs. A fund whose name or description names a theme gets the matching piece; others get one
 * deterministically from their address, like a magazine issue. */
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

type Art = (typeof COVER_ART)[number];
const art = (src: Art['src']) => COVER_ART.find((a) => a.src === src)!;

/** Theme keywords, matched against "name symbol description"; the first matching row wins, so specific themes go first. */
const THEMES: [RegExp, Art][] = [
  [/crypto|bitcoin|\bbtc\b|ether|blockchain|web3|defi/i, art('/tornado.png')],
  [/space|satellite|rocket|launch|orbit|defen[cs]e|aerospace/i, art('/coffee.png')],
  [/chip|semiconductor|\bgpu|silicon|\bai\b|artificial intelligence|data.?cent|robot/i, art('/cassette.png')],
  [/magnificent|\bmag ?7|mega.?cap|big tech|largest/i, art('/giraffehorn.png')],
  [/cloud|software|saas|cyber|internet/i, art('/jellyfish.png')],
  [/fintech|bank|payment|broker|financ|insur|money/i, art('/snail.png')],
  [/dividend|staple|defensive|income|value|health|pharma/i, art('/flower.png')],
  [/energy|oil|gas|commodit|mining|metal|gold/i, art('/sandwave.png')],
  [/climate|clean|solar|water|green|esg/i, art('/ice.png')],
  [/real estate|reit|property|housing|infrastructure/i, art('/jellowchurch.png')],
  [/media|music|entertain|gaming|stream|sport/i, art('/cactus.png')],
  [/consumer|food|restaurant|retail|brand|luxury|travel/i, art('/donut.png')],
];

/** The text theme matching reads for a fund. */
export const coverTheme = (f: { name: string; symbol?: string; description?: string }) =>
  `${f.name} ${f.symbol ?? ''} ${f.description ?? ''}`;

/** Default art for a fund: by theme when `theme` (its name, symbol and description) names one, else by address. */
export function coverFor(address: string, theme?: string) {
  const themed = theme && THEMES.find(([re]) => re.test(theme));
  if (themed) return themed[1];
  let h = 0;
  for (const c of address.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COVER_ART[h % COVER_ART.length];
}

/** Square framed artwork with an optional issue label in the corner. `src` is the manager's own cover, if they set one. */
export function FundCover({
  address,
  src,
  theme,
  label,
  className,
  sizes = '(min-width: 1024px) 33vw, 100vw',
  priority,
}: {
  address: string;
  src?: string | null;
  /** The fund's name, symbol and description, to pick theme-matching default art. */
  theme?: string;
  label?: string;
  className?: string;
  sizes?: string;
  priority?: boolean;
}) {
  const cover = coverFor(address, theme);
  return (
    <div className={cn('relative aspect-square overflow-hidden rounded-sm bg-secondary ring-1 ring-foreground/10', className)}>
      {src ? (
        // Uploaded covers are already resized to 800px WebP by the browser, so they skip the optimizer.
        <Image src={src} alt="Cover art" fill sizes={sizes} priority={priority} unoptimized className="object-cover" />
      ) : (
        <Image src={cover.src} alt={`${cover.title}, cover art`} fill sizes={sizes} priority={priority} className="object-cover" />
      )}
      {label && (
        <span className="absolute left-2 top-2 rounded-sm bg-paper/90 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-foreground backdrop-blur">
          {label}
        </span>
      )}
    </div>
  );
}
