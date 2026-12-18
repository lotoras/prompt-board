import type { RateLimits, RateLimitWindow } from '../../shared/types'

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null

/** Windows up to one day are the short (5h) window; longer ones are weekly. */
const SHORT_WINDOW_MAX_MINS = 1440

function windowOf(raw: unknown): RateLimitWindow | null {
  if (!isObj(raw) || typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) {
    return null
  }
  const mins = typeof raw.windowDurationMins === 'number' ? raw.windowDurationMins : Infinity
  const w: RateLimitWindow = {
    id: mins <= SHORT_WINDOW_MAX_MINS ? 'five_hour' : 'seven_day',
    pct: Math.round(raw.usedPercent)
  }
  if (typeof raw.resetsAt === 'number' && raw.resetsAt > 0) w.resetsAt = raw.resetsAt * 1000
  return w
}

/**
 * Codex usage as `RateLimits`, from the `account/rateLimits/read` result or the
 * `account/rateLimits/updated` params (both carry `rateLimits.primary` / `.secondary`).
 */
export function codexRateLimits(resp: unknown, now: number): RateLimits {
  const limits = isObj(resp) && isObj(resp.rateLimits) ? resp.rateLimits : null
  const windows = limits
    ? [windowOf(limits.primary), windowOf(limits.secondary)].filter(
        (w): w is RateLimitWindow => w !== null
      )
    : []
  windows.sort((a, b) => (a.id === b.id ? 0 : a.id === 'five_hour' ? -1 : 1))
  return { available: windows.length > 0, windows, updatedAt: now }
}
