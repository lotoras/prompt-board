// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const { chat } = vi.hoisted(() => ({ chat: { answer: vi.fn() } }))
vi.mock('../../src/renderer/src/lib/api', () => ({ api: { chat } }))

import { QuestionCard } from '../../src/renderer/src/features/chat/items/QuestionCard'
import type { ChatItem } from '../../src/shared/types'

type QuestionItem = Extract<ChatItem, { kind: 'question' }>

function makeItem(overrides: Partial<QuestionItem> = {}): QuestionItem {
  return {
    kind: 'question',
    id: 'tool-q1',
    state: 'pending',
    questions: [
      {
        question: 'Which database?',
        header: 'DB',
        multiSelect: false,
        options: [
          { label: 'Postgres', description: 'Relational' },
          { label: 'SQLite', description: 'Embedded' }
        ]
      }
    ],
    ...overrides
  }
}

beforeEach(() => chat.answer.mockResolvedValue(undefined))
afterEach(() => {
  cleanup()
  chat.answer.mockReset()
})

describe('QuestionCard', () => {
  it('shows the question and its options as buttons', () => {
    render(<QuestionCard chatId="chat-1" item={makeItem()} />)
    expect(screen.getByText('Which database?')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Postgres/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /SQLite/ })).toBeTruthy()
  })

  it('Send answer sends the picked option label keyed by the question', () => {
    render(<QuestionCard chatId="chat-1" item={makeItem()} />)
    fireEvent.click(screen.getByRole('button', { name: /SQLite/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(chat.answer).toHaveBeenCalledWith('chat-1', 'tool-q1', { 'Which database?': 'SQLite' })
  })

  it('sends a typed other answer instead of an option', () => {
    render(<QuestionCard chatId="chat-1" item={makeItem()} />)
    fireEvent.click(screen.getByRole('button', { name: /other/i }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'DuckDB' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(chat.answer).toHaveBeenCalledWith('chat-1', 'tool-q1', { 'Which database?': 'DuckDB' })
  })

  it('answers every question of the card', () => {
    const item = makeItem({
      questions: [
        makeItem().questions[0],
        {
          question: 'Which ORM?',
          header: 'ORM',
          multiSelect: false,
          options: [
            { label: 'Drizzle', description: '' },
            { label: 'Prisma', description: '' }
          ]
        }
      ]
    })
    render(<QuestionCard chatId="chat-1" item={item} />)
    fireEvent.click(screen.getByRole('button', { name: /Postgres/ }))
    fireEvent.click(screen.getByRole('button', { name: /Prisma/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(chat.answer).toHaveBeenCalledWith('chat-1', 'tool-q1', {
      'Which database?': 'Postgres',
      'Which ORM?': 'Prisma'
    })
  })

  it('Skip answers with null', () => {
    render(<QuestionCard chatId="chat-1" item={makeItem()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    expect(chat.answer).toHaveBeenCalledWith('chat-1', 'tool-q1', null)
  })

  it('an answered question collapses to a compact .answered line without buttons', () => {
    const { container } = render(
      <QuestionCard
        chatId="chat-1"
        item={makeItem({ state: 'answered', answers: { 'Which database?': 'Postgres' } })}
      />
    )
    expect(container.querySelector('.answered')).not.toBeNull()
    expect(screen.getByText(/Postgres/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull()
  })

  it('a skipped question collapses to a compact .answered line', () => {
    const { container } = render(
      <QuestionCard chatId="chat-1" item={makeItem({ state: 'skipped' })} />
    )
    expect(container.querySelector('.answered')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull()
  })

  describe('show conditions ([when: <header> = <labels>])', () => {
    const opts = (...labels: string[]): { label: string; description: string }[] =>
      labels.map((label) => ({ label, description: '' }))
    const conditional = (): QuestionItem =>
      makeItem({
        questions: [
          {
            question: 'Run a pass?',
            header: 'pass',
            multiSelect: false,
            options: opts('Review', 'Simplify', 'No')
          },
          {
            question: 'Who reviews? [when: pass = Review | Review + Simplify]',
            header: 'Reviewer',
            multiSelect: false,
            options: opts('Both (Recommended)', 'Codex', 'Claude')
          },
          {
            question: 'Claude level? [when: Reviewer = Both | Claude]',
            header: 'Claude effort',
            multiSelect: false,
            options: opts('high', 'max')
          }
        ]
      })

    it('hides a conditional question until its condition is met, and strips the tag', () => {
      render(<QuestionCard chatId="chat-1" item={conditional()} />)
      expect(screen.queryByText(/Who reviews\?/)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /^Review/ }))
      expect(screen.getByText('Who reviews?')).toBeTruthy()
      expect(screen.queryByText(/\[when:/)).toBeNull()
      expect(screen.queryByText('Claude level?')).toBeNull()
      // "(Recommended)" on the picked label is ignored by the condition.
      fireEvent.click(screen.getByRole('button', { name: /Both/ }))
      expect(screen.getByText('Claude level?')).toBeTruthy()
    })

    it('sends only the shown questions; a hidden one is not required', () => {
      render(<QuestionCard chatId="chat-1" item={conditional()} />)
      fireEvent.click(screen.getByRole('button', { name: /Simplify/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
      expect(chat.answer).toHaveBeenCalledWith('chat-1', 'tool-q1', { 'Run a pass?': 'Simplify' })
    })

    it('hides a chain again when the first answer changes, and drops its answers', () => {
      render(<QuestionCard chatId="chat-1" item={conditional()} />)
      fireEvent.click(screen.getByRole('button', { name: /^Review/ }))
      fireEvent.click(screen.getByRole('button', { name: /Both/ }))
      fireEvent.click(screen.getByRole('button', { name: /max/ }))
      fireEvent.click(screen.getByRole('button', { name: /^No/ }))
      expect(screen.queryByText('Who reviews?')).toBeNull()
      expect(screen.queryByText('Claude level?')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
      expect(chat.answer).toHaveBeenCalledWith('chat-1', 'tool-q1', { 'Run a pass?': 'No' })
    })

    it('an answered card lists only the questions that were answered, without the tag', () => {
      const item = {
        ...conditional(),
        state: 'answered' as const,
        answers: { 'Run a pass?': 'Simplify' }
      }
      const { container } = render(<QuestionCard chatId="chat-1" item={item} />)
      expect(container.querySelectorAll('.answered').length).toBe(1)
      expect(screen.queryByText(/Who reviews/)).toBeNull()
    })
  })
})
