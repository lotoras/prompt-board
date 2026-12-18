import { describe, expect, it } from 'vitest'
import * as chat from '../../src/shared/chat'

// Imported as a namespace so a missing export fails its own case instead of the whole file.
const c = chat as unknown as Record<string, any>

const CLAUDE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const CODEX_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']

describe('Codex model', () => {
  it('CODEX_MODEL is gpt-6.3-astra', () => {
    expect(c.CODEX_MODEL).toBe('gpt-6.3-astra')
  })

  it('modelLabel knows the Codex model', () => {
    expect(chat.modelLabel('gpt-6.3-astra')).toBe('GPT-6.3-Astra')
  })
})

describe('Codex efforts', () => {
  it('CODEX_EFFORTS lists low to ultra', () => {
    expect(c.CODEX_EFFORTS).toEqual(CODEX_LEVELS)
  })

  it('CODEX_DEFAULT_EFFORT is high', () => {
    expect(c.CODEX_DEFAULT_EFFORT).toBe('high')
  })

  it('EFFORT_LEVELS stays the 5 Claude levels', () => {
    expect(chat.EFFORT_LEVELS).toEqual(CLAUDE_LEVELS)
  })

  it('effortsFor picks the list per agent', () => {
    expect(c.effortsFor('claude')).toEqual(CLAUDE_LEVELS)
    expect(c.effortsFor('codex')).toEqual(CODEX_LEVELS)
  })
})

describe('clampEffort', () => {
  it('turns ultra into max for claude', () => {
    expect(c.clampEffort('ultra', 'claude')).toBe('max')
  })

  it('keeps ultra for codex', () => {
    expect(c.clampEffort('ultra', 'codex')).toBe('ultra')
  })

  it('keeps every other level unchanged', () => {
    for (const level of CLAUDE_LEVELS) {
      expect(c.clampEffort(level, 'claude')).toBe(level)
      expect(c.clampEffort(level, 'codex')).toBe(level)
    }
  })
})

describe('codexTurnEffort', () => {
  it('returns persistent when the Persistent toggle is on', () => {
    expect(c.codexTurnEffort('high', true)).toBe('persistent')
    expect(c.codexTurnEffort('ultra', true)).toBe('persistent')
  })

  it('returns the picked effort when the toggle is off', () => {
    expect(c.codexTurnEffort('high', false)).toBe('high')
    expect(c.codexTurnEffort('ultra', false)).toBe('ultra')
    expect(c.codexTurnEffort('low', false)).toBe('low')
  })
})

describe('persistent toggle', () => {
  it('DEFAULT_TOGGLES has persistent off', () => {
    expect(chat.DEFAULT_TOGGLES).toEqual({
      codex: 'off',
      fanOut: false,
      think: false,
      persistent: false
    })
  })

  it('toChatToggles keeps a boolean persistent', () => {
    expect(
      chat.toChatToggles({ codex: 'off', fanOut: false, think: false, persistent: true })
    ).toEqual({ codex: 'off', fanOut: false, think: false, persistent: true })
    expect(chat.toChatToggles({ persistent: false })).toMatchObject({ persistent: false })
  })

  it('toChatToggles sets persistent false when it is missing or not a boolean', () => {
    expect(chat.toChatToggles(undefined)).toMatchObject({ persistent: false })
    expect(chat.toChatToggles(null)).toMatchObject({ persistent: false })
    expect(chat.toChatToggles({ codex: 'full' })).toMatchObject({ persistent: false })
    expect(chat.toChatToggles({ persistent: 'yes' })).toMatchObject({ persistent: false })
    expect(chat.toChatToggles({ persistent: 1 })).toMatchObject({ persistent: false })
  })

  it('an old ultra: true does not turn persistent on', () => {
    expect(chat.toChatToggles({ codex: 'tests', ultra: true })).toEqual({
      codex: 'tests',
      fanOut: true,
      think: true,
      persistent: false
    })
  })
})
