// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeChat } from './chatFixtures'

const { chat, branches } = vi.hoisted(() => ({
  chat: {
    setActive: vi.fn(),
    update: vi.fn(),
    send: vi.fn(),
    interrupt: vi.fn(),
    close: vi.fn(),
    answer: vi.fn()
  },
  branches: vi.fn()
}))

vi.mock('../../src/renderer/src/lib/api', () => ({
  api: {
    git: { branches },
    chat,
    attachments: {},
    pty: {},
    sessions: { acknowledge: vi.fn(), unacknowledge: vi.fn() }
  }
}))

import { ChatTabs } from '../../src/renderer/src/features/chat/ChatTabs'
import { ChatView } from '../../src/renderer/src/features/chat/ChatView'
import { Composer } from '../../src/renderer/src/features/chat/Composer'
import { WorkspaceBar } from '../../src/renderer/src/features/chat/WorkspaceBar'
import { RateMeters } from '../../src/renderer/src/features/projects/RateMeters'
import { useStore } from '../../src/renderer/src/store'
import type { AccountInfo, ChatMeta } from '../../src/shared/types'

const ACCOUNTS: AccountInfo[] = [
  { id: 1, label: 'Claude 1', available: true },
  { id: 2, label: 'Claude 2', available: true }
]

const codexChat = (over: Partial<ChatMeta> = {}): ChatMeta =>
  makeChat({ agent: 'codex', model: 'gpt-6.3-astra', effort: 'high', ...over })

function seed(c: ChatMeta, codexAvailable = true): void {
  useStore.setState({
    chats: [c],
    items: {},
    accounts: ACCOUNTS,
    codexAvailable,
    activeByProject: {},
    drafts: {
      [c.chatId]: {
        text: '',
        attachments: [],
        workspace: { newWorktree: false, newBranch: false },
        branchTouched: false,
        nameTouched: false
      }
    }
  } as never)
}

beforeEach(() => {
  branches.mockResolvedValue(['main'])
  chat.update.mockImplementation(async () => codexChat())
  chat.setActive.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  branches.mockReset()
  Object.values(chat).forEach((f) => f.mockReset())
})

it('labels a live question as Astra and answers the pending request', () => {
  const c = codexChat({ status: 'waiting' })
  seed(c)
  useStore.setState({
    items: {
      [c.chatId]: [
        {
          kind: 'question',
          id: 'q1',
          state: 'pending',
          questions: [
            {
              header: 'Layout',
              question: 'Which layout?',
              multiSelect: false,
              options: [{ label: 'Grid', description: 'Equal columns' }]
            }
          ]
        }
      ]
    }
  })
  render(<ChatView chat={c} />)
  expect(screen.getByText('Astra is asking')).toBeTruthy()
  fireEvent.click(screen.getByText('Grid'))
  fireEvent.click(screen.getByText('Send answer'))
  expect(chat.answer).toHaveBeenCalledWith(c.chatId, 'q1', { 'Which layout?': 'Grid' })
  expect(chat.send).not.toHaveBeenCalled()
})

describe('Codex start choice', () => {
  it('starts a draft with Codex from the account picker', async () => {
    const c = makeChat({ started: false })
    seed(c)
    render(<WorkspaceBar chat={c} />)
    fireEvent.click(screen.getByRole('button', { name: /Claude account/ }))
    fireEvent.click(screen.getByText('Codex'))
    await waitFor(() =>
      expect(chat.update).toHaveBeenCalledWith(c.chatId, {
        agent: 'codex',
        model: 'gpt-6.3-astra'
      })
    )
  })

  it('switches a Codex draft back to a Claude account', async () => {
    const c = codexChat({ started: false })
    seed(c)
    render(<WorkspaceBar chat={c} />)
    fireEvent.click(screen.getByRole('button', { name: 'Agent: Codex' }))
    fireEvent.click(screen.getByText('Claude 2'))
    await waitFor(() =>
      expect(chat.update).toHaveBeenCalledWith(c.chatId, { agent: 'claude', account: 2 })
    )
  })

  it('greys out Codex when it is not set up on this device', () => {
    const c = makeChat({ started: false })
    seed(c, false)
    render(<WorkspaceBar chat={c} />)
    fireEvent.click(screen.getByRole('button', { name: /Claude account/ }))
    fireEvent.click(screen.getByText('Codex'))
    expect(chat.update).not.toHaveBeenCalled()
  })

  it('names Codex on a started chat and on its tab', () => {
    const c = codexChat({ started: true })
    seed(c)
    render(<WorkspaceBar chat={c} />)
    expect(screen.getByText('Codex')).toBeTruthy()
    cleanup()
    render(<ChatTabs projectKey="proj-1" />)
    expect(screen.getByTitle('Codex')).toBeTruthy()
  })
})

describe('Codex composer', () => {
  it('shows only GPT-6.3-Astra and the Codex controls', () => {
    const c = codexChat()
    seed(c)
    render(<Composer chat={c} />)
    expect(screen.getByText('GPT-6.3-Astra')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Permission mode' })).toBeNull()
    expect(screen.queryByRole('radiogroup', { name: 'Codex' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Fan-out' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Think harder' })).toBeNull()
    expect(screen.getByRole('switch', { name: 'Persistent' })).toBeTruthy()
  })

  it('offers low to ultra in the effort picker', () => {
    const c = codexChat()
    seed(c)
    render(<Composer chat={c} />)
    fireEvent.click(screen.getByRole('button', { name: 'Effort: high' }))
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      expect(screen.getByText(level)).toBeTruthy()
    }
    fireEvent.click(screen.getByText('ultra'))
    expect(chat.update).toHaveBeenCalledWith('chat-1', { effort: 'ultra' })
  })

  it('turns Persistent on', () => {
    const c = codexChat()
    seed(c)
    render(<Composer chat={c} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Persistent' }))
    expect(chat.update).toHaveBeenCalledWith('chat-1', {
      toggles: { codex: 'off', fanOut: false, think: false, persistent: true }
    })
  })
})

describe('Codex usage', () => {
  it('shows the Codex meter beside the Claude meter', () => {
    useStore.setState({
      rateLimits: {
        available: true,
        updatedAt: 1,
        windows: [{ id: 'seven_day', pct: 30 }],
        codex: { available: true, updatedAt: 1, windows: [{ id: 'seven_day', pct: 12 }] }
      }
    } as never)
    render(<RateMeters />)
    expect(screen.getByText('Codex')).toBeTruthy()
    expect(screen.getByText('Claude 1')).toBeTruthy()
    expect(
      screen.getByRole('meter', { name: 'Codex 7d usage' }).getAttribute('aria-valuenow')
    ).toBe('12')
  })

  it('shows Codex alone when Claude reports nothing', () => {
    useStore.setState({
      rateLimits: {
        available: false,
        updatedAt: 1,
        windows: [],
        codex: { available: true, updatedAt: 1, windows: [{ id: 'seven_day', pct: 5 }] }
      }
    } as never)
    render(<RateMeters />)
    expect(screen.getByRole('meter', { name: 'Codex 7d usage' })).toBeTruthy()
  })
})
