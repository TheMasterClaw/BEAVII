import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** A duration in seconds as its two largest units: "45 s", "12 min", "3 h 5 min", "1 d 19 h". */
export function formatAge(sec: number) {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`
}

/** Onchain prices sync once a day (cron, 21:15 UTC); older than this means a run failed or a price was held back. */
export const STALE_PRICE_SEC = 26 * 3600
