// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../../src/renderer/src/lib/api', () => ({ api: { chat: { setActive: vi.fn() } } }))

import { AssistantText } from '../../src/renderer/src/features/chat/items/AssistantText'
import { useStore } from '../../src/renderer/src/store'
import { makeChat } from './chatFixtures'

const storeUrl =
  'https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm'
const bareUrl = 'http://example.org/docs?view=all&page=2#setup'

function renderMessage(markdown: string): void {
  render(<AssistantText item={{ kind: 'assistant', id: 'a1', markdown }} />)
}

afterEach(cleanup)

describe('links in assistant messages', () => {
  it.each([
    ['Playwright', `[Playwright](${storeUrl})`, storeUrl],
    [bareUrl, bareUrl, bareUrl]
  ])('allows a native click on %s in an isolated new window', (name, markdown, url) => {
    renderMessage(markdown)
    const link = screen.getByRole<HTMLAnchorElement>('link', { name })
    expect(fireEvent.click(link)).toBe(true)
    expect(link.href).toBe(url)
    expect(link.target).toBe('_blank')
    expect(link.relList.contains('noopener')).toBe(true)
    expect(link.relList.contains('noreferrer')).toBe(true)
  })

  it('selects the linked chat and cancels browser navigation', () => {
    useStore.setState({ chats: [makeChat(), makeChat({ chatId: 'chat-2', projectKey: 'proj-2' })] })
    renderMessage('[Follow up](#chat=chat-2)')
    expect(fireEvent.click(screen.getByRole('link', { name: 'Follow up' }))).toBe(false)
    expect(useStore.getState().view).toEqual({ kind: 'project', projectKey: 'proj-2' })
    expect(useStore.getState().activeByProject['proj-2']).toBe('chat-2')
  })

  it.each([
    'file:///C:/test.txt',
    'C:/test.txt',
    'javascript:void(0)',
    'custom://example',
    'mailto:test@example.org',
    '../test.txt',
    '//example.org/path'
  ])('keeps the label for %s without a navigable link', (url) => {
    renderMessage(`[Read this](${url})`)
    expect(screen.getByText('Read this')).toBeTruthy()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('keeps inline and fenced code literal', () => {
    renderMessage('`[Playwright](https://example.org)`\n\n```\nhttp://example.org\n```')
    expect(screen.getByText('[Playwright](https://example.org)')).toBeTruthy()
    expect(screen.getByText('http://example.org')).toBeTruthy()
    expect(screen.queryByRole('link')).toBeNull()
  })
})
