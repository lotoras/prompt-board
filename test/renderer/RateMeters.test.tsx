// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('../../src/renderer/src/lib/api', () => ({ api: {} }))

import { RateMeters } from '../../src/renderer/src/features/projects/RateMeters'
import { useStore } from '../../src/renderer/src/store'
import type { RateLimits } from '../../src/shared/types'
import { formatResetDay } from '../../src/shared/chat'

const NOW = 1_800_000_000_000

function seed(limits: RateLimits | null): void {
  useStore.setState({ rateLimits: limits } as never)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  seed(null)
})

describe('RateMeters', () => {
  it('renders nothing without data', () => {
    seed(null)
    render(<RateMeters />)
    expect(screen.queryByRole('meter')).toBeNull()
  })

  it('renders nothing when unavailable', () => {
    seed({ available: false, windows: [{ id: 'five_hour', pct: 10 }], updatedAt: 1 })
    render(<RateMeters />)
    expect(screen.queryByRole('meter')).toBeNull()
  })

  it('renders nothing when available but with no windows', () => {
    seed({ available: true, windows: [], updatedAt: 1 })
    render(<RateMeters />)
    expect(screen.queryByRole('meter')).toBeNull()
  })

  it('renders one meter per window with label, value and percent text', () => {
    seed({
      available: true,
      updatedAt: 1,
      windows: [
        { id: 'five_hour', pct: 42 },
        { id: 'seven_day', pct: 10 },
        { id: 'seven_day_opus', pct: 5 }
      ]
    })
    render(<RateMeters />)
    expect(screen.getAllByRole('meter')).toHaveLength(3)
    expect(screen.getByRole('meter', { name: '5h usage' }).getAttribute('aria-valuenow')).toBe('42')
    expect(screen.getByRole('meter', { name: '7d usage' }).getAttribute('aria-valuenow')).toBe('10')
    expect(screen.getByRole('meter', { name: '7d Opus usage' }).getAttribute('aria-valuenow')).toBe('5')
    expect(screen.getByText('5h')).toBeTruthy()
    expect(screen.getByText('7d Opus')).toBeTruthy()
    expect(screen.getByText('42%')).toBeTruthy()
  })

  it('labels the Sonnet window', () => {
    seed({ available: true, updatedAt: 1, windows: [{ id: 'seven_day_sonnet', pct: 3 }] })
    render(<RateMeters />)
    expect(screen.getByRole('meter', { name: '7d Sonnet usage' })).toBeTruthy()
  })

  it('labels the Fable window', () => {
    seed({ available: true, updatedAt: 1, windows: [{ id: 'seven_day_fable', pct: 7 }] })
    render(<RateMeters />)
    expect(screen.getByRole('meter', { name: '7d Fable usage' }).getAttribute('aria-valuenow')).toBe('7')
  })

  it('shows each Claude 5h reset directly below its percentage and leaves Codex unchanged', () => {
    const first = NOW + 60 * 60000
    const second = NOW + 90 * 60000
    const limits = (resetsAt: number): RateLimits => ({
      available: true,
      updatedAt: NOW,
      windows: [{ id: 'five_hour', pct: 42, resetsAt }]
    })
    seed({ ...limits(first), second: limits(second), codex: limits(first) })
    render(<RateMeters />)
    const row = (name: string) => screen.getByRole('meter', { name }).closest('.rate-row')
    expect(row('5h usage')?.nextElementSibling?.textContent).toBe(`resets ${formatResetDay(first)}`)
    expect(row('Claude 2 5h usage')?.nextElementSibling?.textContent).toBe(`resets ${formatResetDay(second)}`)
    expect(row('Codex 5h usage')?.closest('.rate-item')?.textContent).toBe('5h42%')
  })

  it.each([undefined, NOW - 60000])('hides missing or expired 5h resets (%s)', (resetsAt) => {
    seed({ available: true, updatedAt: NOW, windows: [{ id: 'five_hour', pct: 42, resetsAt }] })
    render(<RateMeters />)
    expect(screen.getByRole('meter').closest('.rate-item')?.textContent).toBe('5h42%')
  })

  it('titles the row with the reset countdown', () => {
    seed({
      available: true,
      updatedAt: 1,
      windows: [{ id: 'five_hour', pct: 42, resetsAt: NOW + (2 * 60 + 14) * 60000 }]
    })
    render(<RateMeters />)
    expect(screen.getByTitle('Resets in 2h 14m')).toBeTruthy()
  })

  it('shows a labelled reset line for both 7d and 7d Fable even when they share a reset', () => {
    const at = NOW + (2 * 1440 + 4 * 60) * 60000
    seed({
      available: true,
      updatedAt: 1,
      windows: [
        { id: 'five_hour', pct: 42, resetsAt: NOW + 60 * 60000 },
        { id: 'seven_day', pct: 10, resetsAt: at },
        { id: 'seven_day_fable', pct: 7, resetsAt: at + 20_000 }
      ]
    })
    render(<RateMeters />)
    const resetBelow = (name: string) =>
      screen.getByRole('meter', { name }).closest('.rate-row')?.nextElementSibling?.textContent
    expect(resetBelow('7d usage')).toBe(`7d resets ${formatResetDay(at)} · in 2d 4h`)
    expect(resetBelow('7d Fable usage')).toBe(`7d Fable resets ${formatResetDay(at + 20_000)} · in 2d 4h`)
  })

  it('shows one labelled line per distinct weekly reset', () => {
    seed({
      available: true,
      updatedAt: 1,
      windows: [
        { id: 'seven_day', pct: 10, resetsAt: NOW + 1440 * 60000 },
        { id: 'seven_day_fable', pct: 7, resetsAt: NOW + 3 * 1440 * 60000 }
      ]
    })
    const { container } = render(<RateMeters />)
    const lines = [...container.querySelectorAll('.rate-reset')].map((l) => l.textContent)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^7d resets .* · in 1d 0h$/)
    expect(lines[1]).toMatch(/^7d Fable resets .* · in 3d 0h$/)
  })

  it('marks rows hot from 70% and crit from 90%', () => {
    seed({
      available: true,
      updatedAt: 1,
      windows: [
        { id: 'five_hour', pct: 69 },
        { id: 'seven_day', pct: 70 },
        { id: 'seven_day_opus', pct: 90 }
      ]
    })
    render(<RateMeters />)
    const m5 = screen.getByRole('meter', { name: '5h usage' })
    const m7 = screen.getByRole('meter', { name: '7d usage' })
    const mo = screen.getByRole('meter', { name: '7d Opus usage' })
    expect(m5.closest('.hot, .crit')).toBeNull()
    expect(m7.closest('.hot')).not.toBeNull()
    expect(m7.closest('.crit')).toBeNull()
    expect(mo.closest('.crit')).not.toBeNull()
  })
})
