/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/explicit-function-return-type */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChatRunner, type ChatRunner, type RunnerDeps } from '../../src/main/chat/runner'
import { createParserState, type ParserState } from '../../src/main/chat/transcriptParser'
import { masterQueryOptions } from '../../src/main/chat/master'
import { DEFAULT_TOGGLES } from '../../src/shared/chat'
import { MASTER_PROJECT_KEY, type ChatMeta } from '../../src/shared/types'

interface QueryParams {
  prompt: AsyncIterable<unknown>
  options: Record<string, any>
}

/** A query that never answers: enough to read the options and to hold permission requests. */
class FakeQuery {
  private waiting: ((r: IteratorResult<any>) => void) | null = null
  interrupt = vi.fn(async () => {})
  applyFlagSettings = vi.fn(async () => {})
  close = vi.fn(() => this.waiting?.({ value: undefined, done: true }))
  constructor(readonly params: QueryParams) {}
  [Symbol.asyncIterator](): AsyncIterator<any> {
    return { next: () => new Promise((resolve) => (this.waiting = resolve)) }
  }
}

function makeChat(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: 'chat1',
    projectKey: 'p1',
    sessionId: 'sess-1',
    title: 'T',
    cwd: 'C:\\work\\p1',
    model: 'opus',
    effort: 'high',
    toggles: DEFAULT_TOGGLES,
    permissionMode: 'bypassPermissions',
    account: 1,
    status: 'idle',
    mode: 'sdk',
    started: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

const SERVER = { type: 'sdk', name: 'master' }

function harness(): {
  runner: ChatRunner
  queries: FakeQuery[]
  emitStatus: ReturnType<typeof vi.fn>
} {
  const queries: FakeQuery[] = []
  const parsers = new Map<string, ParserState>()
  const emitStatus = vi.fn()
  const deps = {
    loadSdk: async () => ({
      query: (params: QueryParams) => {
        const q = new FakeQuery(params)
        queries.push(q)
        return q
      }
    }),
    claudePath: () => 'C:\\bin\\claude.exe',
    readImage: vi.fn(),
    parserFor: (chatId: string) => {
      let p = parsers.get(chatId)
      if (!p) parsers.set(chatId, (p = createParserState()))
      return p
    },
    emitItems: vi.fn(),
    emitStatus,
    emitMeta: vi.fn(),
    optionsFor: async (chat: ChatMeta) =>
      chat.projectKey === MASTER_PROJECT_KEY ? masterQueryOptions(SERVER, 'PROMPT') : undefined
  }
  return { runner: createChatRunner(deps as unknown as RunnerDeps), queries, emitStatus }
}

const input = (text: string) => ({ text, attachments: [], toggles: DEFAULT_TOGGLES })

describe('chat/runner with the master chat', () => {
  let runner: ChatRunner | undefined
  afterEach(() => runner?.closeAll())

  it('runs the master chat without settings, Chrome or built-in tools', async () => {
    const h = harness()
    runner = h.runner
    await runner.send(
      makeChat({ chatId: 'm', projectKey: MASTER_PROJECT_KEY, model: 'sonnet', effort: 'low' }),
      input('what is running?')
    )
    const o = h.queries[0].params.options
    expect(o.settingSources).toEqual([])
    expect(o.mcpServers).toEqual({ master: SERVER })
    expect(o.tools).toEqual([])
    expect(o.allowedTools).toHaveLength(5)
    expect(o.extraArgs).toEqual({ 'replay-user-messages': null })
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'PROMPT' })
    expect(o.model).toBe('sonnet')
    expect(o.effort).toBe('low')
    expect(o.sessionId).toBe('sess-1')
    expect(o.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe('1')
    expect(typeof o.canUseTool).toBe('function')
  })

  it('leaves every other chat as it was', async () => {
    const h = harness()
    runner = h.runner
    await runner.send(makeChat(), input('hi'))
    const o = h.queries[0].params.options
    expect(o.settingSources).toBeUndefined()
    expect(o.mcpServers).toBeUndefined()
    expect(o.tools).toBeUndefined()
    expect(o.extraArgs).toEqual({ chrome: null, 'replay-user-messages': null })
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  it('lists what a chat waits for', async () => {
    const h = harness()
    runner = h.runner
    await runner.send(makeChat({ permissionMode: 'default' }), input('hi'))
    expect(runner.pending('chat1')).toEqual([])
    const canUseTool = h.queries[0].params.options.canUseTool
    const questions = [
      { question: 'Which database?', header: 'DB', multiSelect: false, options: [] }
    ]
    void canUseTool('AskUserQuestion', { questions }, { toolUseID: 'q1' })
    void canUseTool(
      'Bash',
      { command: 'npm test' },
      { toolUseID: 'p1', title: 'Claude wants to run npm test' }
    )
    expect(runner.pending('chat1')).toEqual([
      { toolUseId: 'q1', kind: 'question', input: { questions } },
      {
        toolUseId: 'p1',
        kind: 'permission',
        input: { command: 'npm test' },
        title: 'Claude wants to run npm test',
        summary: 'npm test'
      }
    ])
    expect(h.emitStatus).toHaveBeenCalledWith('chat1', 'waiting', 'question')
    runner.answerQuestion('chat1', 'q1', { 'Which database?': 'Postgres' })
    expect(runner.pending('chat1').map((p) => p.toolUseId)).toEqual(['p1'])
    expect(runner.pending('nope')).toEqual([])
  })
})
