// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { assistant, makeAttachment, makeChat, turnEnd, user } from './chatFixtures'
import type { ChatItem, ChatMeta } from '../../src/shared/types'

const { send, answer } = vi.hoisted(() => ({
  send: vi.fn().mockResolvedValue(undefined),
  answer: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('../../src/renderer/src/lib/api', () => ({
  api: { chat: { send, answer }, git: { branches: vi.fn().mockResolvedValue(['main']) } }
}))

import { ChatView } from '../../src/renderer/src/features/chat/ChatView'
import { useStore } from '../../src/renderer/src/store'
import { EMPTY_DRAFT } from '../../src/renderer/src/store/chatsSlice'

const choices = 'Review + Simplify / Review / Simplify / No'
const markdown = `**Checks passed.**\n\nThreebrain pass with Fable 5.2 at medium? ${choices}`
const reply = { kind: 'assistant', id: 'reply', markdown } as const
const combined = /^Review\s*\+\s*Simplify/i
const button = (name: RegExp) => screen.getByRole('button', { name })

function show(items: ChatItem[] = [reply, turnEnd('end')], overrides: Partial<ChatMeta> = {}) {
  const chat = makeChat({ agent: 'codex', model: 'gpt-6.3-astra', ...overrides })
  const draft = { ...EMPTY_DRAFT, text: 'Unsent note', attachments: [makeAttachment()] }
  useStore.setState({
    chats: [chat],
    items: { [chat.chatId]: items },
    drafts: { [chat.chatId]: draft },
    codexAvailable: true
  })
  render(<ChatView chat={chat} />)
  return { chat, draft }
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Threebrain closing offer in ChatView', () => {
  it('keeps the report and suggestion and replaces the choices with a question', () => {
    show()
    expect(screen.getByText('Checks passed.').tagName).toBe('STRONG')
    expect(document.body.textContent).toMatch(/Fable 5\.2 at medium/i)
    expect(button(combined)).toBeTruthy()
    expect(button(/^Review\b(?!\s*\+)/i)).toBeTruthy()
    expect(button(/^Simplify\b/i)).toBeTruthy()
    expect(button(/^No\b/i)).toBeTruthy()
    expect(document.body.textContent).not.toContain(choices)
    expect(send).not.toHaveBeenCalled()
  })

  it('sends the selected review and effort to this chat and preserves the draft', async () => {
    const { chat, draft } = show()
    fireEvent.click(button(combined))
    fireEvent.click(button(/^Astra\b/i))
    fireEvent.click(button(/^high\b/i))
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(button(/send answer/i))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    const [input] = send.mock.calls[0]
    expect(input).toMatchObject({ chatId: chat.chatId, attachments: [] })
    expect(input.text).toMatch(/review\s*\+\s*simplify/i)
    expect(input.text).toMatch(/astra/i)
    expect(input.text).toMatch(/high/i)
    expect(input.text).not.toContain(draft.text)
    expect(useStore.getState().drafts[chat.chatId]).toEqual(draft)
    expect(answer).not.toHaveBeenCalled()
  })

  it('can send Simplify without picking a reviewer', async () => {
    show()
    fireEvent.click(button(/^Simplify\b/i))
    fireEvent.click(button(/send answer/i))
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringMatching(/simplify/i) })
      )
    )
  })

  it('dismisses Skip locally', async () => {
    show()
    fireEvent.click(button(/^skip\b/i))
    await waitFor(() => expect(screen.queryByRole('button', { name: combined })).toBeNull())
    expect(send).not.toHaveBeenCalled()
    expect(answer).not.toHaveBeenCalled()
  })

  it.each<[string, ChatItem[], Partial<ChatMeta>]>([
    ['Claude', [reply], { agent: 'claude', model: 'opus' }],
    ['streaming', [{ ...reply, streaming: true }], { status: 'busy' }],
    ['older reply', [reply, turnEnd('end'), user('next'), assistant('Done.')], {}],
    ['ordinary Markdown', [assistant(`Example choices are **${choices}** in the docs.`)], {}]
  ])('keeps %s as plain transcript content', (_, items, chat) => {
    show(items, chat)
    expect(document.body.textContent).toContain(choices)
    expect(screen.queryByRole('button', { name: combined })).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('Threebrain offer formatting', () => {
  it('keeps a quoted example as text', () => {
    show([{ ...reply, markdown: '> Threebrain pass? ' + choices }])
    expect(document.body.textContent).toContain(choices)
    expect(screen.queryByRole('button', { name: combined })).toBeNull()
  })

  it('sends both effort levels for individually bold choices', async () => {
    show([
      {
        ...reply,
        markdown: 'Threebrain pass? **Review + Simplify**, **Review**, **Simplify**, or **No**?'
      }
    ])
    fireEvent.click(button(/^Review$/))
    fireEvent.click(button(/^Both$/))
    fireEvent.click(button(/^max$/))
    expect(button(/send answer/i).hasAttribute('disabled')).toBe(true)
    fireEvent.click(button(/^low$/))
    fireEvent.click(button(/send answer/i))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0][0].text).toMatch(/Fable.*max\s+Astra.*low/i)
  })
})
