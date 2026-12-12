import Image from 'next/image';
import { cn } from '@/lib/utils';

/** Generated cover art for ITFs, styled like the cover of a fund factsheet or research note: a sector colour, a
 * chart motif drawn from the fund's address (so every fund's is its own and never changes), its ticker and sector.
 * A fund whose name or description names a theme gets that sector's colour and motif; others get one by address.
 * A manager's uploaded cover replaces it. */

type Motif = 'area' | 'bars' | 'rings' | 'dots' | 'steps' | 'columns';
export interface Sector {
  name: string;
  bg: string;
  ink: string; // text and rules
  accent: string; // the chart
  motif: Motif;
}

const S = (name: string, bg: string, accent: string, motif: Motif, ink = '#f4efe6'): Sector => ({ name, bg, ink, accent, motif });
const SECTORS = {
  crypto: S('Digital Assets', '#1b2238', '#e2b04a', 'area'),
  space: S('Aerospace & Defense', '#1d2731', '#9db6cc', 'rings'),
  semis: S('Semiconductors & AI', '#122b27', '#6fcfa6', 'columns'),
  mega: S('Mega-Cap Leaders', '#231c18', '#d6a05b', 'bars'),
  software: S('Software & Cloud', '#172c49', '#8fc3d9', 'dots'),
  fintech: S('Financials', '#35181f', '#e3c28f', 'steps'),
  income: S('Dividend & Defensive', '#283226', '#cfc68f', 'bars'),
  energy: S('Energy & Materials', '#33200f', '#ec8a4a', 'area'),
  climate: S('Clean Energy', '#173531', '#a9dcbc', 'rings'),
  property: S('Real Estate', '#2c2925', '#cdb998', 'columns'),
  media: S('Media & Entertainment', '#261833', '#e6a3c2', 'dots'),
  consumer: S('Consumer', '#3d2317', '#f1c088', 'steps'),
};
const DEFAULTS: Sector[] = [
  S('Index Token Fund', '#1a1714', '#e07a3c', 'area'),
  S('Index Token Fund', '#1c2433', '#b9c7d8', 'bars'),
  S('Index Token Fund', '#20291f', '#c5d39a', 'columns'),
  S('Index Token Fund', '#2e1b16', '#e4ab84', 'steps'),
];

/** Theme keywords, matched against "name symbol description"; the first matching row wins, so specific themes go first. */
const THEMES: [RegExp, Sector][] = [
  [/crypto|bitcoin|\bbtc\b|ether|blockchain|web3|defi/i, SECTORS.crypto],
  [/space|satellite|rocket|launch|orbit|defen[cs]e|aerospace/i, SECTORS.space],
  [/chip|semiconductor|\bgpu|silicon|\bai\b|artificial intelligence|data.?cent|robot/i, SECTORS.semis],
  [/magnificent|\bmag ?7|mega.?cap|big tech|largest/i, SECTORS.mega],
  [/cloud|software|saas|cyber|internet/i, SECTORS.software],
  [/fintech|bank|payment|broker|financ|insur|money/i, SECTORS.fintech],
  [/dividend|staple|defensive|income|value|health|pharma/i, SECTORS.income],
  [/energy|oil|gas|commodit|mining|metal|gold/i, SECTORS.energy],
  [/climate|clean|solar|water|green|esg/i, SECTORS.climate],
  [/real estate|reit|property|housing|infrastructure/i, SECTORS.property],
  [/media|music|entertain|gaming|stream|sport/i, SECTORS.media],
  [/consumer|food|restaurant|retail|brand|luxury|travel/i, SECTORS.consumer],
];

/** The text theme matching reads for a fund. */
export const coverTheme = (f: { name: string; symbol?: string; description?: string }) =>
  `${f.name} ${f.symbol ?? ''} ${f.description ?? ''}`;

function hash(s: string) {
  let h = 2166136261;
  for (const c of s.toLowerCase()) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h;
}
/** Small seeded PRNG (mulberry32), so a fund's chart is the same on every render. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Cover style for a fund: its theme's sector when `theme` (name, symbol and description) names one, else by address. */
export function coverFor(address: string, theme?: string): Sector {
  const themed = theme && THEMES.find(([re]) => re.test(theme));
  return themed ? themed[1] : DEFAULTS[hash(address) % DEFAULTS.length];
}

const f = (n: number) => Math.round(n * 10) / 10;

/** A rising, noisy series in [0, 1], `n` points long. */
function series(r: () => number, n: number) {
  const out: number[] = [];
  let v = 0.25 + r() * 0.15;
  for (let i = 0; i < n; i++) {
    v += (r() - 0.38) * 0.12;
    v = Math.min(0.95, Math.max(0.08, v));
    out.push(v);
  }
  return out;
}

/** The chart motif, drawn in the box x0..x1, y0..y1 (SVG units). */
function MotifArt({ s, seed, x0, x1, y0, y1 }: { s: Sector; seed: number; x0: number; x1: number; y0: number; y1: number }) {
  const r = rng(seed);
  const w = x1 - x0;
  const h = y1 - y0;
  const y = (v: number) => f(y1 - v * h);
  switch (s.motif) {
    case 'area':
    case 'steps': {
      const pts = series(r, s.motif === 'area' ? 32 : 14);
      const dx = w / (pts.length - 1);
      let d = `M${x0} ${y(pts[0])}`;
      pts.forEach((v, i) => {
        if (i === 0) return;
        const x = f(x0 + i * dx);
        d += s.motif === 'steps' ? ` H${x} V${y(v)}` : ` L${x} ${y(v)}`;
      });
      const last = pts[pts.length - 1];
      return (
        <g>
          <path d={`${d} V${y1} H${x0} Z`} fill={s.accent} opacity={0.14} />
          <path d={d} fill="none" stroke={s.accent} strokeWidth={3} strokeLinejoin="round" />
          <circle cx={x1} cy={y(last)} r={6} fill={s.accent} />
        </g>
      );
    }
    case 'bars':
    case 'columns': {
      const n = s.motif === 'bars' ? 12 : 7;
      const pts = series(r, n);
      const gap = s.motif === 'bars' ? 6 : 12;
      const bw = (w - gap * (n - 1)) / n;
      return (
        <g>
          {pts.map((v, i) => (
            <rect
              key={i}
              x={f(x0 + i * (bw + gap))}
              y={y(v)}
              width={f(bw)}
              height={f(v * h)}
              fill={s.accent}
              opacity={i === n - 1 ? 1 : 0.35 + (0.45 * i) / n}
            />
          ))}
        </g>
      );
    }
    case 'rings': {
      // Concentric allocation arcs, like a portfolio-weight chart.
      const cx = x0 + w / 2;
      const cy = y0 + h / 2 + 6;
      const rings = 4;
      return (
        <g fill="none" strokeLinecap="butt">
          {Array.from({ length: rings }, (_, i) => {
            const rad = Math.min(w, h) / 2 - i * 22;
            const frac = 0.35 + r() * 0.55;
            const c = 2 * Math.PI * rad;
            return (
              <g key={i} transform={`rotate(-90 ${f(cx)} ${f(cy)})`}>
                <circle cx={f(cx)} cy={f(cy)} r={f(rad)} stroke={s.ink} strokeOpacity={0.1} strokeWidth={12} />
                <circle cx={f(cx)} cy={f(cy)} r={f(rad)} stroke={s.accent} strokeOpacity={1 - i * 0.2} strokeWidth={12} strokeDasharray={`${f(c * frac)} ${f(c)}`} />
              </g>
            );
          })}
        </g>
      );
    }
    case 'dots': {
      // A holdings matrix: a grid of positions, some weighted.
      const cols = 10;
      const rows = 6;
      const sx = w / (cols - 1);
      const sy = h / (rows - 1);
      return (
        <g>
          {Array.from({ length: cols * rows }, (_, i) => {
            const v = r();
            return (
              <circle
                key={i}
                cx={f(x0 + (i % cols) * sx)}
                cy={f(y0 + Math.floor(i / cols) * sy)}
                r={v > 0.72 ? 8 : 4}
                fill={v > 0.72 ? s.accent : s.ink}
                opacity={v > 0.72 ? 1 : 0.22}
              />
            );
          })}
        </g>
      );
    }
  }
}

/** The generated cover as an SVG. `compact` drops the text, for thumbnails too small to read it. */
export function CoverArt({ address, symbol, theme, compact, className }: { address: string; symbol?: string; theme?: string; compact?: boolean; className?: string }) {
  const s = coverFor(address, theme);
  const seed = hash(address);
  const ticker = (symbol || 'ITF').slice(0, 10); // as written: tickers like bMAG7 keep their lowercase prefix
  const tickerSize = Math.min(88, 336 / (ticker.length * 0.68)); // fit the width, whatever the ticker's length
  const serial = address.slice(2, 6).toUpperCase();
  const mono = 'var(--font-jetbrains-mono), ui-monospace, monospace';
  return (
    <svg viewBox="0 0 400 400" className={className} role="img" aria-label={`${ticker} cover, ${s.name}`} preserveAspectRatio="xMidYMid slice">
      <rect width={400} height={400} fill={s.bg} />
      {compact ? (
        <MotifArt s={s} seed={seed} x0={60} x1={340} y0={80} y1={320} />
      ) : (
        <>
          {/* Faint gridlines behind the chart, as on a factsheet. */}
          {[0, 1, 2, 3].map((i) => (
            <line key={i} x1={32} x2={368} y1={78 + i * 48} y2={78 + i * 48} stroke={s.ink} strokeOpacity={0.08} strokeWidth={1} />
          ))}
          <text x={368} y={44} textAnchor="end" fill={s.ink} fillOpacity={0.6} fontFamily={mono} fontSize={12} letterSpacing={2}>
            ITF · NO. {serial}
          </text>
          <MotifArt s={s} seed={seed} x0={32} x1={368} y0={72} y1={226} />
          <line x1={32} x2={368} y1={250} y2={250} stroke={s.ink} strokeOpacity={0.5} strokeWidth={1} />
          <text x={30} y={336} fill={s.ink} fontFamily="var(--font-instrument-serif), Georgia, serif" fontSize={f(tickerSize)}>
            {ticker}
          </text>
          <text x={32} y={370} fill={s.accent} fontFamily={mono} fontSize={13} letterSpacing={2}>
            {s.name.toUpperCase()}
          </text>
        </>
      )}
    </svg>
  );
}

/** Square framed cover with an optional label in the corner. `src` is the manager's own cover, if they set one. */
export function FundCover({
  address,
  src,
  theme,
  symbol,
  label,
  compact,
  className,
  sizes = '(min-width: 1024px) 33vw, 100vw',
  priority,
}: {
  address: string;
  src?: string | null;
  /** The fund's name, symbol and description, to pick the sector style. */
  theme?: string;
  /** Ticker printed on the generated cover. */
  symbol?: string;
  label?: string;
  compact?: boolean;
  className?: string;
  sizes?: string;
  priority?: boolean;
}) {
  return (
    <div className={cn('relative aspect-square overflow-hidden rounded-sm bg-secondary ring-1 ring-foreground/10', className)}>
      {src ? (
        // Uploaded covers are already resized to 800px WebP by the browser, so they skip the optimizer.
        <Image src={src} alt="Cover art" fill sizes={sizes} priority={priority} unoptimized className="object-cover" />
      ) : (
        <CoverArt address={address} symbol={symbol} theme={theme} compact={compact} className="absolute inset-0 h-full w-full" />
      )}
      {label && (
        <span className="absolute left-2 top-2 rounded-sm bg-paper/90 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-foreground backdrop-blur">
          {label}
        </span>
      )}
    </div>
  );
}
