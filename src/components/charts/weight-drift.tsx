'use client';

import { useState } from 'react';
import { useWidth } from './chart-utils';

export interface DriftRow {
  id: string;
  label: string;
  /** Current value held, USD. */
  valueUsd: number;
  /** Target weight, basis points. */
  targetBps: number;
}

const ROW = 28;
const BAR = 14;
const LABEL_W = 64;
const VALUE_W = 64;

const fmtPp = (n: number) => `${n > 0.005 ? '+' : n < -0.005 ? '−' : ''}${Math.abs(n).toFixed(2)} pp`;

/**
 * How far each holding sits from its target weight (current weight among the holdings minus target, in percentage
 * points). Diverging bars from a zero baseline: overweight to the right in blue, underweight to the left in red.
 */
export function WeightDrift({ rows, label }: { rows: DriftRow[]; label: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<string | null>(null);
  const total = rows.reduce((a, r) => a + r.valueUsd, 0);
  if (!(total > 0) || rows.length === 0) return null;

  const data = rows.map((r) => {
    const actual = (r.valueUsd / total) * 100;
    const target = r.targetBps / 100;
    return { ...r, actual, target, drift: actual - target };
  });
  const maxAbs = Math.max(0.5, ...data.map((d) => Math.abs(d.drift)));
  const plotW = Math.max(20, width - LABEL_W - VALUE_W * 2);
  const half = plotW / 2;
  const zeroX = LABEL_W + VALUE_W + half;
  const height = data.length * ROW + 20;
  const shown = data.find((d) => d.id === active);
  const shownIdx = shown ? data.indexOf(shown) : -1;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-hidden>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: 'var(--viz-under)' }} />Underweight</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: 'var(--viz-1)' }} />Overweight</span>
      </div>
      <div ref={ref} className="relative" style={{ height }}>
        {width > 0 && (
          <svg width={width} height={height} role="list" aria-label={label}>
            <line x1={zeroX} x2={zeroX} y1={0} y2={data.length * ROW} stroke="var(--muted-foreground)" strokeOpacity={0.55} />
            {data.map((d, i) => {
              const w = (Math.abs(d.drift) / maxAbs) * half;
              const over = d.drift >= 0;
              const cy = i * ROW + ROW / 2;
              const x0 = over ? zeroX + 1 : zeroX - 1 - w;
              return (
                <g
                  key={d.id}
                  role="listitem"
                  tabIndex={0}
                  aria-label={`${d.label}: ${d.actual.toFixed(2)}% held vs ${d.target.toFixed(2)}% target, ${fmtPp(d.drift)}`}
                  className="outline-none"
                  onPointerEnter={() => setActive(d.id)}
                  onPointerLeave={() => setActive(null)}
                  onFocus={() => setActive(d.id)}
                  onBlur={() => setActive(null)}
                >
                  {/* full-row hit target */}
                  <rect x={0} y={i * ROW} width={width} height={ROW} fill={active === d.id ? 'var(--muted)' : 'transparent'} rx={4} />
                  <text x={8} y={cy} dy="0.32em" fontSize={12} fill="var(--foreground)" fontWeight={500}>
                    {d.label.length > 8 ? `${d.label.slice(0, 7)}…` : d.label}
                  </text>
                  {w > 0.5 && (
                    <path
                      d={
                        over
                          ? `M${x0},${cy - BAR / 2}h${Math.max(0, w - 4)}a4,4 0 0 1 4,4v${BAR - 8}a4,4 0 0 1 -4,4h${-Math.max(0, w - 4)}z`
                          : `M${x0 + w},${cy - BAR / 2}h${-Math.max(0, w - 4)}a4,4 0 0 0 -4,4v${BAR - 8}a4,4 0 0 0 4,4h${Math.max(0, w - 4)}z`
                      }
                      fill={over ? 'var(--viz-1)' : 'var(--viz-under)'}
                    />
                  )}
                  <text
                    x={over ? zeroX + w + 6 : zeroX - w - 6}
                    y={cy}
                    dy="0.32em"
                    fontSize={11}
                    textAnchor={over ? 'start' : 'end'}
                    fill="var(--muted-foreground)"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {fmtPp(d.drift)}
                  </text>
                </g>
              );
            })}
            <text x={zeroX} y={height - 4} fontSize={11} textAnchor="middle" fill="var(--muted-foreground)">on target</text>
          </svg>
        )}
        {shown && (
          <div
            role="status"
            className="pointer-events-none absolute z-10 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md"
            style={{ top: shownIdx * ROW + ROW, left: LABEL_W }}
          >
            <div className="mb-1 font-medium">{shown.label}</div>
            <div className="flex justify-between gap-4"><span className="text-muted-foreground">Held</span><span className="tabular-nums">{shown.actual.toFixed(2)}%</span></div>
            <div className="flex justify-between gap-4"><span className="text-muted-foreground">Target</span><span className="tabular-nums">{shown.target.toFixed(2)}%</span></div>
            <div className="flex justify-between gap-4"><span className="text-muted-foreground">Drift</span><span className="tabular-nums">{fmtPp(shown.drift)}</span></div>
          </div>
        )}
      </div>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none">Show data table</summary>
        <table className="mt-2 w-full">
          <thead>
            <tr className="border-b text-left">
              <th className="py-1 pr-4 font-medium">Stock</th>
              <th className="py-1 pr-4 text-right font-medium">Held</th>
              <th className="py-1 pr-4 text-right font-medium">Target</th>
              <th className="py-1 text-right font-medium">Drift</th>
            </tr>
          </thead>
          <tbody>
            {data.map((d) => (
              <tr key={d.id} className="border-b last:border-0 text-foreground">
                <td className="py-1 pr-4">{d.label}</td>
                <td className="py-1 pr-4 text-right tabular-nums">{d.actual.toFixed(2)}%</td>
                <td className="py-1 pr-4 text-right tabular-nums">{d.target.toFixed(2)}%</td>
                <td className="py-1 text-right tabular-nums">{fmtPp(d.drift)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
