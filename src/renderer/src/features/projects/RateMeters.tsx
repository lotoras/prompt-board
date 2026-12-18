import { useEffect, useState } from 'react'
import { formatCountdown, formatResetDay, formatResetIn } from '../../../../shared/chat'
import type { RateLimitWindowId, RateLimits } from '../../../../shared/types'
import { useStore } from '../../store'

const LABELS: Record<RateLimitWindowId, string> = {
  five_hour: '5h',
  seven_day: '7d',
  seven_day_opus: '7d Opus',
  seven_day_fable: '7d Fable',
  seven_day_sonnet: '7d Sonnet'
}

const shows = (l: RateLimits | undefined): l is RateLimits =>
  Boolean(l?.available && l.windows.length > 0)

/** Re-renders every 30 s so the countdowns stay current. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  return now
}

function MeterGroup({
  limits,
  now,
  showFiveHourReset = false,
  title,
  prefix = ''
}: {
  limits: RateLimits
  now: number
  showFiveHourReset?: boolean
  title?: string
  prefix?: string
}): React.JSX.Element {
  return (
    <>
      {title && <div className="rate-group">{title}</div>}
      {limits.windows.map((w) => {
        const label = LABELS[w.id]
        const weekly = w.id !== 'five_hour'
        const reset = (weekly || showFiveHourReset) && w.resetsAt && w.resetsAt > now ? w.resetsAt : null
        const pct = Math.max(0, Math.min(100, w.pct))
        const tone = pct >= 90 ? ' crit' : pct >= 70 ? ' hot' : ''
        return (
          <div key={w.id} className="rate-item">
            <div className={`rate-row${tone}`} title={formatResetIn(w.resetsAt, now) || undefined}>
              <span className="rate-lbl">{label}</span>
              <div
                className="rate-bar"
                role="meter"
                aria-label={`${prefix}${label} usage`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={w.pct}
              >
                <i style={{ width: `${pct}%` }} />
              </div>
              <span className="rate-pct num">{`${w.pct}%`}</span>
            </div>
            {reset && (
              <div className="rate-reset">
                {weekly ? `${label} resets` : 'resets'} <b>{formatResetDay(reset)}</b>
                {weekly && <span className="num">{` · in ${formatCountdown(reset, now)}`}</span>}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

export function RateMeters(): React.JSX.Element | null {
  const limits = useStore((s) => s.rateLimits)
  const now = useNow()
  const second = limits?.second
  const codex = limits?.codex
  if (!limits || (!shows(limits) && !shows(second) && !shows(codex))) return null
  // With more than one group, each one gets a title.
  const titled = [shows(limits), shows(second), shows(codex)].filter(Boolean).length > 1
  return (
    <div className="rate-meters">
      {shows(limits) && (
        <MeterGroup limits={limits} now={now} title={titled ? 'Claude 1' : undefined} showFiveHourReset />
      )}
      {shows(second) && (
        <MeterGroup limits={second} now={now} title="Claude 2" prefix="Claude 2 " showFiveHourReset />
      )}
      {shows(codex) && <MeterGroup limits={codex} now={now} title="Codex" prefix="Codex " />}
    </div>
  )
}
