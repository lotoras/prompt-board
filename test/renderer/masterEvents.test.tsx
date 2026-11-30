// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../../src/renderer/src/lib/api', () => ({ api: { chat: { setActive: vi.fn() } } }))

import { applyRecord, createParserState } from '../../src/main/chat/transcriptParser'
import { groupItems } from '../../src/renderer/src/features/chat/groupItems'
import { EventRow } from '../../src/renderer/src/features/chat/items/EventRow'
import { QueuedMessages } from '../../src/renderer/src/features/chat/items/QueuedMessages'
import { useStore } from '../../src/renderer/src/store'
import { parseEventLine } from '../../src/shared/chat'
import { MASTER_PROJECT_KEY, type ChatItem } from '../../src/shared/types'
import { assistant, makeChat, user } from './chatFixtures'

const LINE_A = '[session event] newco-app · Fix test needs you: a question: Which DB? [chat:chat-1]'
const LINE_B = '[session event] ai-brain · Hooks finished: All done. [chat:chat-2]'

afterEach(cleanup)

describe('session events in the transcript parser', () => {
  it('turns a pushed event message into one event item', () => {
    const items = applyRecord(createParserState(), {
      type: 'user',
      uuid: 'u1',
      message: { role: 'user', content: `${LINE_A}\n${LINE_B}` }
    })
    expect(items).toEqual([{ kind: 'event', id: 'u1', lines: [LINE_A, LINE_B] }])
  })

  it('keeps a normal prompt a user item', () => {
    const items = applyRecord(createParserState(), {
      type: 'user',
      uuid: 'u2',
      message: { role: 'user', content: 'what is running?' }
    })
    expect(items[0].kind).toBe('user')
  })
})

describe('session events in the chat view', () => {
  const event: ChatItem = { kind: 'event', id: 'e1', lines: [LINE_A, LINE_B] }

  it('starts a turn on an event', () => {
    const blocks = groupItems([user('u1'), assistant('a1'), event, assistant('a2')])
    expect(blocks.map((b) => b.type)).toEqual(['user', 'assistant', 'event', 'assistant'])
  })

  it('splits a line into its text and its chat id', () => {
    expect(parseEventLine(LINE_B)).toEqual({
      text: 'ai-brain · Hooks finished: All done.',
      chatId: 'chat-2'
    })
    expect(parseEventLine('[session event] x finished: y')).toEqual({ text: 'x finished: y' })
  })

  it('shows one compact row per line and opens the session on click', () => {
    useStore.setState({
      chats: [makeChat({ chatId: 'chat-2', projectKey: 'proj-2' })],
      view: { kind: 'project', projectKey: MASTER_PROJECT_KEY }
    })
    render(<EventRow item={event as Extract<ChatItem, { kind: 'event' }>} />)
    const rows = screen.getAllByRole('button')
    expect(rows).toHaveLength(2)
    expect(rows[1].textContent).toBe('ai-brain · Hooks finished: All done.')
    fireEvent.click(rows[1])
    expect(useStore.getState().view).toEqual({ kind: 'project', projectKey: 'proj-2' })
    expect(useStore.getState().activeByProject['proj-2']).toBe('chat-2')
  })

  it('does not show a queued event as a message of the user', () => {
    const { container } = render(
      <QueuedMessages chat={makeChat({ queued: [{ id: 'q1', text: LINE_A, attachments: [] }] })} />
    )
    expect(container.textContent).toBe('')
  })

  it('gives the master view its one fixed tab', () => {
    useStore.setState({
      chats: [makeChat({ chatId: 'm1', projectKey: MASTER_PROJECT_KEY })],
      activeByProject: { [MASTER_PROJECT_KEY]: 'board' }
    })
    expect(useStore.getState().activeTabFor(MASTER_PROJECT_KEY)).toBe('m1')
  })
})
