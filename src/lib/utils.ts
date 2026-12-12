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

/**
 * The scheduled sync pushes a price when it moves and re-pushes every price at least hourly (PRICE_REFRESH_SEC), so
 * older than this means runs are failing or the sync keeps skipping the token (a held-back move or a dead source).
 */
export const STALE_PRICE_SEC = 3 * 3600
