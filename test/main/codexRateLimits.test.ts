import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexRateLimits } from '../../src/main/codex/rateLimits'

const NOW = 1_800_000_000_000

const fixture = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/codex/turn-stream.json'), 'utf8')
) as { notifications: { method: string; params: any }[] }

const win = (usedPercent: number, windowDurationMins: number, resetsAt: number) => ({
  usedPercent,
  windowDurationMins,
  resetsAt
})

describe('codexRateLimits (account/rateLimits/read result)', () => {
  it('maps a 7-day primary window and skips a null secondary', () => {
    const r = codexRateLimits(
      { rateLimits: { primary: win(12, 10080, 1_797_758_510), secondary: null } },
      NOW
    )
    expect(r).toEqual({
      available: true,
      windows: [{ id: 'seven_day', pct: 12, resetsAt: 1_797_758_510_000 }],
      updatedAt: NOW
    })
  })

  it('maps a 300-min window to five_hour and a 10080-min window to seven_day', () => {
    const r = codexRateLimits(
      {
        rateLimits: {
          primary: win(40, 300, 1_797_000_000),
          secondary: win(70, 10080, 1_797_500_000)
        }
      },
      NOW
    )
    expect(r.available).toBe(true)
    expect(r.updatedAt).toBe(NOW)
    expect(r.windows).toEqual([
      { id: 'five_hour', pct: 40, resetsAt: 1_797_000_000_000 },
      { id: 'seven_day', pct: 70, resetsAt: 1_797_500_000_000 }
    ])
  })

  it('puts five_hour first even when it is the secondary window', () => {
    const r = codexRateLimits(
      {
        rateLimits: {
          primary: win(70, 10080, 1_797_500_000),
          secondary: win(40, 300, 1_797_000_000)
        }
      },
      NOW
    )
    expect(r.windows.map((w) => w.id)).toEqual(['five_hour', 'seven_day'])
    expect(r.windows[0].pct).toBe(40)
    expect(r.windows[1].pct).toBe(70)
  })

  it('treats windows up to 1440 min as five_hour and longer ones as seven_day', () => {
    expect(
      codexRateLimits({ rateLimits: { primary: win(1, 1440, 1), secondary: null } }, NOW).windows[0]
        .id
    ).toBe('five_hour')
    expect(
      codexRateLimits({ rateLimits: { primary: win(1, 1441, 1), secondary: null } }, NOW).windows[0]
        .id
    ).toBe('seven_day')
  })

  it('rounds usedPercent (already 0-100)', () => {
    const a = codexRateLimits(
      { rateLimits: { primary: win(12.6, 10080, 1), secondary: null } },
      NOW
    )
    expect(a.windows[0].pct).toBe(13)
    const b = codexRateLimits({ rateLimits: { primary: win(12.4, 300, 1), secondary: null } }, NOW)
    expect(b.windows[0].pct).toBe(12)
    const c = codexRateLimits({ rateLimits: { primary: win(1, 300, 1), secondary: null } }, NOW)
    expect(c.windows[0].pct).toBe(1)
  })

  it('converts resetsAt from epoch seconds to ms', () => {
    const r = codexRateLimits(
      { rateLimits: { primary: win(5, 300, 1_797_154_008), secondary: null } },
      NOW
    )
    expect(r.windows[0].resetsAt).toBe(1_797_154_008_000)
  })
})

describe('codexRateLimits (account/rateLimits/updated params)', () => {
  it('maps the recorded notification params', () => {
    const n = fixture.notifications.find((x) => x.method === 'account/rateLimits/updated')
    expect(n).toBeDefined()
    const r = codexRateLimits(n!.params, NOW)
    expect(r).toEqual({
      available: true,
      windows: [{ id: 'seven_day', pct: 0, resetsAt: 1_797_758_510_000 }],
      updatedAt: NOW
    })
  })
})

describe('codexRateLimits garbage input', () => {
  const EMPTY = { available: false, windows: [], updatedAt: NOW }

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'nope'],
    ['a number', 42],
    ['an empty object', {}],
    ['null rateLimits', { rateLimits: null }],
    ['rateLimits as a string', { rateLimits: 'x' }],
    ['both windows null', { rateLimits: { primary: null, secondary: null } }]
  ])('returns unavailable for %s', (_label, input) => {
    expect(codexRateLimits(input, NOW)).toEqual(EMPTY)
  })
})
