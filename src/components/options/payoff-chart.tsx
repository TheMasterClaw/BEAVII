'use client';

import { useId, useMemo, useState } from 'react';

interface Props {
  curve: { price: number; pnl: number }[];
  spot: number;
  breakevens?: number[];
  /** ±1 standard deviation band to shade, as [low, high] prices. */
  moveRange?: [number, number];
  height?: number;
  label: string;
}

const W = 640;
const PAD = { l: 52, r: 12, t: 12, b: 26 };
const fmt = (n: number) =>
  `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0 })}`;

/** P&L at expiry across prices: green above zero, red below, spot / breakevens / expected move marked. */
export function PayoffChart({ curve, spot, breakevens = [], moveRange, height = 220, label }: Props) {
  const id = useId().replace(/:/g, '');
  const [hover, setHover] = useState<number | null>(null);
  const H = height;

  const view = useMemo(() => {
    if (curve.length < 2) return null;
    // Show the central part of the curve (±~3 SD lives in the middle of the ±5 SD grid) so the shape is readable.
    const lo = moveRange ? Math.max(curve[0].price, spot - 3 * (spot - moveRange[0])) : curve[0].price;
    const hi = moveRange ? Math.min(curve[curve.length - 1].price, spot + 3 * (moveRange[1] - spot)) : curve[curve.length - 1].price;
    const pts = curve.filter((c) => c.price >= lo && c.price <= hi);
    const ys = pts.map((p) => p.pnl);
    let yMin = Math.min(0, ...ys);
    let yMax = Math.max(0, ...ys);
    if (yMax - yMin < 1e-9) {
      yMax += 1;
      yMin -= 1;
    }
    const padY = (yMax - yMin) * 0.08;
    yMin -= padY;
    yMax += padY;
    const x = (p: number) => PAD.l + ((p - lo) / (hi - lo)) * (W - PAD.l - PAD.r);
    const y = (v: number) => PAD.t + ((yMax - v) / (yMax - yMin)) * (H - PAD.t - PAD.b);
    const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.price).toFixed(1)},${y(p.pnl).toFixed(1)}`).join('');
    return { lo, hi, pts, x, y, path, yMin, yMax };
  }, [curve, spot, moveRange, H]);

  if (!view) return null;
  const { lo, hi, pts, x, y, path, yMin, yMax } = view;
  const zeroY = y(0);
  const hovered = hover != null ? pts[hover] : null;
  const ticks = [yMin + (yMax - yMin) * 0.08, 0, yMax - (yMax - yMin) * 0.08];

  return (
    <figure className="w-full">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label={label}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = ((e.clientX - r.left) / r.width) * W;
          const price = lo + ((px - PAD.l) / (W - PAD.l - PAD.r)) * (hi - lo);
          let best = 0;
          for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i].price - price) < Math.abs(pts[best].price - price)) best = i;
          setHover(best);
        }}
      >
        <defs>
          <clipPath id={`above-${id}`}>
            <rect x={0} y={0} width={W} height={Math.max(zeroY, 0)} />
          </clipPath>
          <clipPath id={`below-${id}`}>
            <rect x={0} y={zeroY} width={W} height={Math.max(H - zeroY, 0)} />
          </clipPath>
        </defs>
        {moveRange && (
          <rect
            x={x(Math.max(moveRange[0], lo))}
            y={PAD.t}
            width={Math.max(x(Math.min(moveRange[1], hi)) - x(Math.max(moveRange[0], lo)), 0)}
            height={H - PAD.t - PAD.b}
            className="fill-muted"
            opacity={0.5}
          />
        )}
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="stroke-border" strokeDasharray={t === 0 ? undefined : '2 4'} />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" className="fill-muted-foreground text-[10px] tabular-nums">
              {fmt(t)}
            </text>
          </g>
        ))}
        <path d={`${path}L${x(pts[pts.length - 1].price)},${zeroY}L${x(pts[0].price)},${zeroY}Z`} className="fill-success/15" clipPath={`url(#above-${id})`} />
        <path d={`${path}L${x(pts[pts.length - 1].price)},${zeroY}L${x(pts[0].price)},${zeroY}Z`} className="fill-destructive/15" clipPath={`url(#below-${id})`} />
        <path d={path} fill="none" strokeWidth={2} className="stroke-success" clipPath={`url(#above-${id})`} />
        <path d={path} fill="none" strokeWidth={2} className="stroke-destructive" clipPath={`url(#below-${id})`} />
        <line x1={x(spot)} x2={x(spot)} y1={PAD.t} y2={H - PAD.b} className="stroke-foreground" strokeDasharray="3 3" />
        <text x={x(spot)} y={H - 8} textAnchor="middle" className="fill-foreground text-[10px] tabular-nums">
          now {fmt(spot)}
        </text>
        {breakevens
          .filter((b) => b > lo && b < hi)
          .map((b) => (
            <g key={b}>
              <circle cx={x(b)} cy={zeroY} r={3.5} className="fill-background stroke-foreground" />
            </g>
          ))}
        {hovered && (
          <g>
            <line x1={x(hovered.price)} x2={x(hovered.price)} y1={PAD.t} y2={H - PAD.b} className="stroke-muted-foreground" />
            <circle cx={x(hovered.price)} cy={y(hovered.pnl)} r={4} className={hovered.pnl >= 0 ? 'fill-success' : 'fill-destructive'} />
          </g>
        )}
      </svg>
      <figcaption className="mt-1 flex justify-between text-xs text-muted-foreground tabular-nums">
        <span>{hovered ? `At ${fmt(hovered.price)} on expiry: ${hovered.pnl >= 0 ? '+' : ''}${fmt(hovered.pnl)}` : 'Hover to see P&L at any price on expiry'}</span>
        <span>{moveRange ? 'Shaded: expected move (±1 SD)' : ''}</span>
      </figcaption>
    </figure>
  );
}
