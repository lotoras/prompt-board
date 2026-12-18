import { describe, expect, it, vi } from 'vitest'
import type { AppServerOptions } from '../../src/main/codex/appServer'
import { createCodexRunner } from '../../src/main/codex/runner'
import type { ChatAttachment, ChatItem, ChatItemsEvent, ChatMeta } from '../../src/shared/types'

// ---------------------------------------------------------------------------
// Fake AppServerClient
// ---------------------------------------------------------------------------

type Handler = (params: any) => unknown

function fakeClient(handlers: Record<string, Handler> = {}) {
  /** Requests and onThreadStarted calls, in call order. */
  const log: string[] = []
  const requests: { method: string; params: any }[] = []
  const listeners = new Set<(method: string, params: any) => void>()
  const emit = (method: string, params: unknown) => {
    for (const l of [...listeners]) l(method, params)
  }
  const defaults: Record<string, Handler> = {
    'thread/start': () => ({ thread: { id: 'T1' } }),
    'thread/resume': (p) => ({ thread: { id: p?.threadId } }),
    'turn/start': () => ({ turn: { id: 'U1', status: 'inProgress', items: [] } }),
    'turn/steer': () => ({ turnId: 'U1' }),
    // Assumed real app-server behaviour: an interrupt ends the turn with turn/completed (interrupted).
    'turn/interrupt': (p) => {
      setTimeout(() =>
        emit('turn/completed', {
          threadId: p?.threadId,
          turn: { id: p?.turnId, items: [], status: 'interrupted', error: null, durationMs: 5 }
        })
      )
      return {}
    },
    'thread/turns/list': () => ({ data: [], nextCursor: null })
  }
  const client = {
    closed: false,
    request: vi.fn(async (method: string, params?: any) => {
      log.push(`req:${method}`)
      requests.push({ method, params })
      const h = handlers[method] ?? defaults[method]
      return h ? h(params) : {}
    }),
    notify: vi.fn(),
    onNotification: vi.fn((cb: (method: string, params: any) => void) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }),
    close: vi.fn()
  }
  return {
    client,
    log,
    requests,
    of: (method: string) => requests.filter((r) => r.method === method).map((r) => r.params),
    /** Deliver a server notification, then let the runner's async handlers settle. */
    push: async (method: string, params: unknown) => {
      emit(method, params)
      await new Promise((r) => setTimeout(r, 0))
    }
  }
}

function setup(handlers: Record<string, Handler> = {}) {
  const fake = fakeClient(handlers)
  const deps = {
    client: vi.fn(async (_options?: AppServerOptions) => fake.client),
    sendReply: vi.fn(async (_chatId: string, _text: string) => {}),
    emitItems: vi.fn((_e: ChatItemsEvent) => {}),
    emitStatus: vi.fn((_chatId: string, _status: string) => {}),
    emitMeta: vi.fn((_chatId: string, _patch: Partial<ChatMeta>) => {}),
    onThreadStarted: vi.fn((chatId: string, threadId: string) => {
      fake.log.push(`threadStarted:${chatId}:${threadId}`)
    }),
    onRateLimits: vi.fn((_params: unknown) => {})
  }
  const runner = createCodexRunner(deps as any)
  /** Every upserted item for a chat, in emit order. */
  const upserts = (chatId = 'c1'): ChatItem[] =>
    deps.emitItems.mock.calls
      .map((c) => c[0])
      .filter((e) => e.chatId === chatId)
      .flatMap((e) => e.upsert ?? [])
  const lastUpsert = (id: string, chatId = 'c1') =>
    upserts(chatId)
      .filter((i) => i.id === id)
      .at(-1)
  return { fake, deps, runner, upserts, lastUpsert }
}

function chat(over: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: 'c1',
    projectKey: 'c:/work/demo',
    sessionId: 'pre-assigned-uuid',
    title: 'New chat',
    cwd: 'C:\\work\\demo',
    model: 'gpt-6.3-astra',
    effort: 'high',
    toggles: { codex: 'off', fanOut: false, think: false, persistent: false },
    permissionMode: 'bypassPermissions',
    account: 1,
    agent: 'codex',
    status: 'idle',
    mode: 'sdk',
    started: false,
    createdAt: 1,
    updatedAt: 1,
    ...over
  }
}

const started = (over: Partial<ChatMeta> = {}) => chat({ started: true, sessionId: 'S1', ...over })

/** Fire a send without depending on when its promise settles. */
function fire(p: Promise<unknown>): void {
  p.catch(() => {})
}

const turnStarted = (threadId: string, turnId = 'U1') => ({
  threadId,
  turn: { id: turnId, items: [], status: 'inProgress', error: null, durationMs: null }
})

const turnCompleted = (threadId: string, turnId = 'U1', over: Record<string, unknown> = {}) => ({
  threadId,
  turn: { id: turnId, items: [], status: 'completed', error: null, durationMs: 1234, ...over }
})

// ---------------------------------------------------------------------------
// send: draft / started / steer / interrupt
// ---------------------------------------------------------------------------

describe('codex runner send on a draft', () => {
  it('starts a thread with full access, reports the thread id, then starts the turn', async () => {
    const { fake, deps, runner } = setup()
    fire(runner.send(chat(), { text: 'hello', attachments: [] }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(1))

    expect(fake.of('thread/start')).toHaveLength(1)
    expect(fake.of('thread/start')[0]).toMatchObject({
      model: 'gpt-6.3-astra',
      cwd: 'C:\\work\\demo',
      config: { features: { default_mode_request_user_input: true } },
      approvalPolicy: 'never',
      sandbox: 'danger-full-access'
    })
    expect(fake.of('thread/resume')).toHaveLength(0)
    expect(deps.onThreadStarted).toHaveBeenCalledWith('c1', 'T1')

    const iStart = fake.log.indexOf('req:thread/start')
    const iCb = fake.log.indexOf('threadStarted:c1:T1')
    const iTurn = fake.log.indexOf('req:turn/start')
    expect(iStart).toBeGreaterThanOrEqual(0)
    expect(iCb).toBeGreaterThan(iStart)
    expect(iTurn).toBeGreaterThan(iCb)

    expect(fake.of('turn/start')[0]).toMatchObject({
      threadId: 'T1',
      model: 'gpt-6.3-astra',
      effort: 'high'
    })
  })

  it('sends the text as a text input', async () => {
    const { fake, runner } = setup()
    fire(runner.send(chat(), { text: '  fix the bug  ', attachments: [] }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(1))
    expect(fake.of('turn/start')[0].input).toEqual([
      { type: 'text', text: 'fix the bug', text_elements: [] }
    ])
  })
})

describe('codex runner turn effort', () => {
  it('uses the chosen effort when Persistent is off', async () => {
    const { fake, runner } = setup()
    fire(runner.send(chat({ effort: 'ultra' }), { text: 'go', attachments: [] }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(1))
    expect(fake.of('turn/start')[0].effort).toBe('ultra')
  })

  it('uses persistent when the Persistent toggle is on', async () => {
    const { fake, runner } = setup()
    fire(
      runner.send(
        chat({
          effort: 'low',
          toggles: { codex: 'off', fanOut: false, think: false, persistent: true }
        }),
        { text: 'go', attachments: [] }
      )
    )
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(1))
    expect(fake.of('turn/start')[0].effort).toBe('persistent')
  })
})

describe('codex runner send on a started chat', () => {
  it('resumes the thread once, then starts turns on it', async () => {
    const { fake, deps, runner } = setup()
    fire(runner.send(started(), { text: 'one', attachments: [] }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(1))

    expect(fake.of('thread/start')).toHaveLength(0)
    expect(deps.onThreadStarted).not.toHaveBeenCalled()
    expect(fake.of('thread/resume')).toHaveLength(1)
    expect(fake.of('thread/resume')[0]).toMatchObject({
      threadId: 'S1',
      cwd: 'C:\\work\\demo',
      config: { features: { default_mode_request_user_input: true } },
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      excludeTurns: true
    })
    expect(fake.log.indexOf('req:thread/resume')).toBeLessThan(fake.log.indexOf('req:turn/start'))
    expect(fake.of('turn/start')[0]).toMatchObject({ threadId: 'S1', model: 'gpt-6.3-astra' })

    await fake.push('turn/started', turnStarted('S1'))
    await fake.push('turn/completed', turnCompleted('S1'))
    fire(runner.send(started(), { text: 'two', attachments: [] }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(2))
    expect(fake.of('thread/resume')).toHaveLength(1)
    expect(fake.of('turn/steer')).toHaveLength(0)
  })
})

describe('async agentMessage questions', () => {
  async function pending() {
    const s = setup()
    await s.runner.send(started(), { text: 'go', attachments: [] })
    await s.fake.push('item/completed', {
      threadId: 'S1',
      turnId: 'U1',
      item: {
        type: 'agentMessage',
        id: 'M1',
        text: '**Which theme?** Light or Dark',
        delivery: 'async',
        questions: [
          { title: 'Which theme?', options: ['Light', 'Dark'] },
          { title: 'What title?', options: null }
        ]
      }
    })
    const card = s.upserts().find((item) => item.kind === 'question')
    expect(card).toMatchObject({
      state: 'pending',
      questions: [
        { question: 'Which theme?', options: [{ label: 'Light' }, { label: 'Dark' }] },
        { question: 'What title?', options: [] }
      ]
    })
    expect(s.upserts().some((item) => item.kind === 'assistant')).toBe(false)
    expect(s.deps.emitStatus).not.toHaveBeenCalledWith('c1', 'waiting')
    await s.fake.push('turn/completed', turnCompleted('S1'))
    expect(s.lastUpsert(card!.id)).toMatchObject({ state: 'pending' })
    return { ...s, card: card! }
  }

  it('sends one reply with the questions and answers after turn completion', async () => {
    const { runner, card, deps, lastUpsert } = await pending()
    const answers = { 'Which theme?': 'Dark', 'What title?': 'My page' }
    await runner.answerQuestion('c1', card.id, answers)
    await runner.answerQuestion('c1', card.id, answers)
    expect(deps.sendReply).toHaveBeenCalledTimes(1)
    const [chatId, text] = deps.sendReply.mock.calls[0]
    expect(chatId).toBe('c1')
    expect(text).toMatch(/Which theme\?[\s\S]*Dark/)
    expect(text).toMatch(/What title\?[\s\S]*My page/)
    expect(lastUpsert(card.id)).toMatchObject({ state: 'answered', answers })
  })

  it('skips locally without sending a reply', async () => {
    const { runner, card, deps, lastUpsert } = await pending()
    await runner.answerQuestion('c1', card.id, null)
    expect(lastUpsert(card.id)).toMatchObject({ state: 'skipped' })
    expect(deps.sendReply).not.toHaveBeenCalled()
  })
})

describe('codex runner questions', () => {
  const options = [
    { label: 'Light', description: 'White background' },
    { label: 'Dark', description: 'Black background' }
  ]

  async function pending() {
    const s = setup()
    await s.runner.send(started(), { text: 'go', attachments: [] })
    const request = s.deps.client.mock.calls[0][0]?.onServerRequest
    expect(request).toBeTypeOf('function')
    const response = Promise.resolve(
      request!(
        'item/tool/requestUserInput',
        {
          threadId: 'S1',
          turnId: 'U1',
          itemId: 'item-1',
          questions: [
            { id: 'theme', header: 'Theme', question: 'Which theme?', options },
            { id: 'title', header: 'Title', question: 'What title?', options: null }
          ]
        },
        42
      )
    )
    const card = s.upserts().find((item) => item.kind === 'question')
    expect(card).toMatchObject({
      state: 'pending',
      questions: [
        { header: 'Theme', question: 'Which theme?', options, multiSelect: false },
        { header: 'Title', question: 'What title?', options: [] }
      ]
    })
    return { ...s, response, card: card! }
  }

  it('waits for the matching card and maps selected and custom answers to question ids', async () => {
    const { runner, deps, card, response, lastUpsert } = await pending()
    const settled = vi.fn()
    void response.then(settled)
    await runner.answerQuestion('other', card.id, null)
    await runner.answerQuestion('c1', 'wrong', null)
    expect(await runner.history(started())).toContainEqual(card)
    expect(settled).not.toHaveBeenCalled()
    expect(deps.emitStatus).toHaveBeenLastCalledWith('c1', 'waiting')
    const answers = { 'Which theme?': 'Dark', 'What title?': 'My page' }
    await runner.answerQuestion('c1', card.id, answers)
    await expect(response).resolves.toEqual({
      answers: { theme: { answers: ['Dark'] }, title: { answers: ['My page'] } }
    })
    await runner.answerQuestion('c1', card.id, null)
    expect(lastUpsert(card.id)).toMatchObject({ state: 'answered', answers })
    expect(deps.emitStatus).toHaveBeenLastCalledWith('c1', 'busy')
  })

  it('returns empty answers on skip', async () => {
    const { runner, card, response, lastUpsert } = await pending()
    await runner.answerQuestion('c1', card.id, null)
    await expect(response).resolves.toEqual({ answers: {} })
    expect(lastUpsert(card.id)).toMatchObject({ state: 'skipped' })
  })

  it.each(['turn/completed', 'serverRequest/resolved', 'close'])(
    'clears outstanding questions on %s and ignores late answers',
    async (event) => {
      const { runner, fake, card, deps, response } = await pending()
      if (event === 'close') runner.close('c1')
      else if (event === 'turn/completed') await fake.push(event, turnCompleted('S1'))
      else await fake.push(event, { threadId: 'S1', requestId: 42 })
      await expect(response).resolves.toEqual({ answers: {} })
      expect(await runner.history(started())).not.toContainEqual(card)
      deps.emitItems.mockClear()
      deps.emitStatus.mockClear()
      await runner.answerQuestion('c1', card.id, { 'What title?': 'Too late' })
      expect(deps.emitItems).not.toHaveBeenCalled()
      expect(deps.emitStatus).not.toHaveBeenCalled()
    }
  )
})

describe('codex runner steer and interrupt', () => {
  async function activeTurn() {
    const s = setup()
    fire(s.runner.send(started(), { text: 'first', attachments: [] }))
    await vi.waitFor(() => expect(s.fake.of('turn/start')).toHaveLength(1))
    await s.fake.push('turn/started', turnStarted('S1', 'U1'))
    return s
  }

  it('steers the active turn when a second message arrives', async () => {
    const { fake, runner } = await activeTurn()
    fire(runner.send(started(), { text: 'also this', attachments: [] }))
    await vi.waitFor(() => expect(fake.of('turn/steer')).toHaveLength(1))
    expect(fake.of('turn/steer')[0]).toMatchObject({
      threadId: 'S1',
      expectedTurnId: 'U1',
      input: [{ type: 'text', text: 'also this', text_elements: [] }]
    })
    expect(fake.of('turn/start')).toHaveLength(1)
  })

  it('interrupt(chatId) interrupts the active turn', async () => {
    const { fake, runner } = await activeTurn()
    fire(runner.interrupt('c1') as Promise<unknown>)
    await vi.waitFor(() => expect(fake.of('turn/interrupt')).toHaveLength(1))
    expect(fake.of('turn/interrupt')[0]).toMatchObject({ threadId: 'S1', turnId: 'U1' })
  })

  it('send with interrupt: true interrupts first, then starts a new turn', async () => {
    const { fake, runner } = await activeTurn()
    fire(runner.send(started(), { text: 'instead', attachments: [] }, { interrupt: true }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(2))
    expect(fake.of('turn/interrupt')).toHaveLength(1)
    expect(fake.of('turn/steer')).toHaveLength(0)
    const iInt = fake.log.indexOf('req:turn/interrupt')
    const iTurn = fake.log.lastIndexOf('req:turn/start')
    expect(iInt).toBeLessThan(iTurn)
    expect(fake.of('turn/start')[1].input).toEqual([
      { type: 'text', text: 'instead', text_elements: [] }
    ])
  })
})

describe('codex runner attachments', () => {
  const image: ChatAttachment = {
    path: 'C:\\shots\\screen.png',
    name: 'screen.png',
    kind: 'image',
    size: 10
  }
  const file: ChatAttachment = { path: 'C:\\work\\demo\\a.ts', name: 'a.ts', kind: 'file', size: 5 }

  it('sends an image as a localImage input', async () => {
    const { fake, runner } = setup()
    fire(runner.send(chat(), { text: 'look', attachments: [image] }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(1))
    const input = fake.of('turn/start')[0].input
    expect(input).toContainEqual({ type: 'text', text: 'look', text_elements: [] })
    expect(input).toContainEqual({ type: 'localImage', path: 'C:\\shots\\screen.png' })
    expect(input[0].type).toBe('text')
  })

  it('lists a non-image file in the text', async () => {
    const { fake, runner } = setup()
    fire(runner.send(chat(), { text: 'read it', attachments: [file] }))
    await vi.waitFor(() => expect(fake.of('turn/start')).toHaveLength(1))
    expect(fake.of('turn/start')[0].input).toEqual([
      {
        type: 'text',
        text: 'read it\n\nAttached files:\n- C:\\work\\demo\\a.ts',
        text_elements: []
      }
    ])
  })
})

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

describe('codex runner notifications', () => {
  async function running() {
    const s = setup()
    fire(s.runner.send(chat(), { text: 'go', attachments: [] }))
    await vi.waitFor(() => expect(s.fake.of('turn/start')).toHaveLength(1))
    return s
  }

  it('turn/started sets busy; turn/completed adds turn-end and sets idle', async () => {
    const { fake, deps, lastUpsert } = await running()
    await fake.push('turn/started', turnStarted('T1', 'U1'))
    expect(deps.emitStatus).toHaveBeenCalledWith('c1', 'busy')

    await fake.push('turn/completed', turnCompleted('T1', 'U1', { durationMs: 4321 }))
    expect(lastUpsert('end-U1')).toEqual({ kind: 'turn-end', id: 'end-U1', durationMs: 4321 })
    expect(deps.emitStatus).toHaveBeenLastCalledWith('c1', 'idle')
  })

  it('a failed turn adds an error item', async () => {
    const { fake, deps, upserts } = await running()
    await fake.push('turn/started', turnStarted('T1', 'U1'))
    await fake.push(
      'turn/completed',
      turnCompleted('T1', 'U1', {
        status: 'failed',
        error: { message: 'Usage limit reached', codexErrorInfo: null, additionalDetails: null }
      })
    )
    expect(upserts()).toContainEqual(
      expect.objectContaining({
        kind: 'system',
        tone: 'error',
        text: expect.stringContaining('Usage limit reached')
      })
    )
    expect(deps.emitStatus).toHaveBeenLastCalledWith('c1', 'idle')
  })

  it('isRunning follows the turn', async () => {
    const { fake, runner } = await running()
    await fake.push('turn/started', turnStarted('T1', 'U1'))
    expect(runner.isRunning('c1')).toBe(true)
    await fake.push('turn/completed', turnCompleted('T1', 'U1'))
    expect(runner.isRunning('c1')).toBe(false)
  })

  it('item/started and item/completed upsert the mapped items', async () => {
    const { fake, lastUpsert } = await running()
    const item = {
      type: 'commandExecution',
      id: 'exec-1',
      command: 'dir',
      cwd: 'C:\\work\\demo',
      status: 'inProgress',
      commandActions: [{ type: 'unknown', command: 'dir' }],
      aggregatedOutput: null,
      exitCode: null
    }
    await fake.push('item/started', { threadId: 'T1', turnId: 'U1', item })
    expect(lastUpsert('exec-1')).toMatchObject({ kind: 'tool', name: 'Bash', status: 'running' })

    await fake.push('item/completed', {
      threadId: 'T1',
      turnId: 'U1',
      item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: 'a.txt\n' }
    })
    expect(lastUpsert('exec-1')).toMatchObject({ kind: 'tool', status: 'ok', result: 'a.txt' })
  })

  it('agentMessage deltas stream into one assistant item', async () => {
    const { fake, lastUpsert } = await running()
    await fake.push('item/started', {
      threadId: 'T1',
      turnId: 'U1',
      item: { type: 'agentMessage', id: 'M1', text: '', phase: 'final_answer' }
    })
    await fake.push('item/agentMessage/delta', {
      threadId: 'T1',
      turnId: 'U1',
      itemId: 'M1',
      delta: 'Hel'
    })
    expect(lastUpsert('M1')).toMatchObject({ kind: 'assistant', markdown: 'Hel', streaming: true })
    await fake.push('item/agentMessage/delta', {
      threadId: 'T1',
      turnId: 'U1',
      itemId: 'M1',
      delta: 'lo'
    })
    expect(lastUpsert('M1')).toMatchObject({
      kind: 'assistant',
      markdown: 'Hello',
      streaming: true
    })

    await fake.push('item/completed', {
      threadId: 'T1',
      turnId: 'U1',
      item: { type: 'agentMessage', id: 'M1', text: 'Hello', phase: 'final_answer' }
    })
    const done = lastUpsert('M1') as Extract<ChatItem, { kind: 'assistant' }>
    expect(done).toMatchObject({ kind: 'assistant', markdown: 'Hello' })
    expect(done.streaming).toBeFalsy()
  })

  it('thread/tokenUsage/updated updates the context meta', async () => {
    const { fake, deps } = await running()
    await fake.push('thread/tokenUsage/updated', {
      threadId: 'T1',
      turnId: 'U1',
      tokenUsage: {
        total: { totalTokens: 50000 },
        last: { totalTokens: 11790 },
        modelContextWindow: 258400
      }
    })
    expect(deps.emitMeta).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ contextTokens: 11790, contextWindow: 258400 })
    )
  })

  it('account/rateLimits/updated goes to onRateLimits', async () => {
    const { fake, deps } = await running()
    const params = {
      rateLimits: {
        primary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1797758510 },
        secondary: null
      }
    }
    await fake.push('account/rateLimits/updated', params)
    expect(deps.onRateLimits).toHaveBeenCalledWith(params)
  })

  it('an error that will not retry adds a system error item', async () => {
    const { fake, upserts } = await running()
    await fake.push('error', {
      threadId: 'T1',
      turnId: 'U1',
      willRetry: false,
      error: { message: 'stream disconnected', codexErrorInfo: null, additionalDetails: null }
    })
    expect(upserts()).toContainEqual(
      expect.objectContaining({
        kind: 'system',
        tone: 'error',
        text: expect.stringContaining('stream disconnected')
      })
    )
  })

  it('ignores notifications for another thread', async () => {
    const { fake, deps } = await running()
    deps.emitItems.mockClear()
    deps.emitStatus.mockClear()
    deps.emitMeta.mockClear()
    await fake.push('turn/started', turnStarted('OTHER', 'X1'))
    await fake.push('item/completed', {
      threadId: 'OTHER',
      turnId: 'X1',
      item: { type: 'agentMessage', id: 'MX', text: 'not mine' }
    })
    await fake.push('item/agentMessage/delta', {
      threadId: 'OTHER',
      turnId: 'X1',
      itemId: 'MX',
      delta: 'x'
    })
    await fake.push('thread/tokenUsage/updated', {
      threadId: 'OTHER',
      turnId: 'X1',
      tokenUsage: { last: { totalTokens: 1 }, modelContextWindow: 2 }
    })
    await fake.push('turn/completed', turnCompleted('OTHER', 'X1'))
    expect(deps.emitItems).not.toHaveBeenCalled()
    expect(deps.emitStatus).not.toHaveBeenCalled()
    expect(deps.emitMeta).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// history / rate limits
// ---------------------------------------------------------------------------

describe('codex runner history', () => {
  const t = (id: string, msgId: string, text: string) => ({
    id,
    items: [{ type: 'agentMessage', id: msgId, text }],
    status: 'completed',
    error: null,
    durationMs: 10
  })

  it('returns [] for a draft without asking the server', async () => {
    const { fake, runner } = setup()
    await expect(runner.history(chat())).resolves.toEqual([])
    expect(fake.of('thread/turns/list')).toHaveLength(0)
  })

  it('lists all turns, following nextCursor, and maps them', async () => {
    const { fake, runner } = setup({
      'thread/turns/list': (p) =>
        p?.cursor === 'page2'
          ? { data: [t('U2', 'a2', 'second')], nextCursor: null }
          : { data: [t('U1', 'a1', 'first')], nextCursor: 'page2' }
    })
    const items = await runner.history(started())
    const calls = fake.of('thread/turns/list')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ threadId: 'S1', itemsView: 'full', sortDirection: 'asc' })
    expect(calls[0].cursor ?? null).toBeNull()
    expect(calls[1]).toMatchObject({
      threadId: 'S1',
      itemsView: 'full',
      sortDirection: 'asc',
      cursor: 'page2'
    })
    expect(items).toEqual([
      expect.objectContaining({ kind: 'assistant', id: 'a1', markdown: 'first' }),
      { kind: 'turn-end', id: 'end-U1', durationMs: 10 },
      expect.objectContaining({ kind: 'assistant', id: 'a2', markdown: 'second' }),
      { kind: 'turn-end', id: 'end-U2', durationMs: 10 }
    ])
  })
})

describe('codex runner readRateLimits', () => {
  it('returns the account/rateLimits/read result', async () => {
    const result = { rateLimits: { primary: null, secondary: null } }
    const { fake, runner } = setup({ 'account/rateLimits/read': () => result })
    await expect(runner.readRateLimits()).resolves.toEqual(result)
    expect(fake.of('account/rateLimits/read')).toHaveLength(1)
  })

  it('returns null when the request fails', async () => {
    const { runner } = setup({
      'account/rateLimits/read': () => {
        throw new Error('not logged in')
      }
    })
    await expect(runner.readRateLimits()).resolves.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// A turn that ends while a command runs leaves the command stopped
// ---------------------------------------------------------------------------

describe('turn end with a running command', () => {
  it('marks the running tool as stopped', async () => {
    const { fake, runner, lastUpsert } = setup()
    await runner.send(chat(), { text: 'go', attachments: [] })
    await fake.push('turn/started', turnStarted('T1'))
    await fake.push('item/started', {
      threadId: 'T1',
      turnId: 'U1',
      item: { type: 'commandExecution', id: 'cmd-1', command: 'sleep 30', status: 'inProgress' }
    })
    expect(lastUpsert('cmd-1')).toMatchObject({ kind: 'tool', status: 'running' })
    await fake.push('turn/completed', turnCompleted('T1', 'U1', { status: 'interrupted' }))
    expect(lastUpsert('cmd-1')).toMatchObject({ kind: 'tool', status: 'error', result: 'Stopped' })
  })

  it('leaves a finished tool as it is', async () => {
    const { fake, deps, runner } = setup()
    await runner.send(chat(), { text: 'go', attachments: [] })
    const item = { type: 'commandExecution', id: 'cmd-2', command: 'dir', exitCode: 0 }
    await fake.push('item/started', { threadId: 'T1', item: { ...item, status: 'inProgress' } })
    await fake.push('item/completed', { threadId: 'T1', item: { ...item, status: 'completed' } })
    deps.emitItems.mockClear()
    await fake.push('turn/completed', turnCompleted('T1'))
    const ids = deps.emitItems.mock.calls.flatMap((c) => (c[0].upsert ?? []).map((i) => i.id))
    expect(ids).toEqual(['end-U1'])
  })
})

// ---------------------------------------------------------------------------
// One app-server per chat
// ---------------------------------------------------------------------------

describe('one app-server per chat', () => {
  it('starts a client per chat and closes only the closed chat', async () => {
    const a = fakeClient()
    const b = fakeClient({ 'thread/start': () => ({ thread: { id: 'T2' } }) })
    const clients = [a.client, b.client]
    const deps = {
      client: vi.fn(async () => clients.shift()),
      emitItems: vi.fn(),
      emitStatus: vi.fn(),
      emitMeta: vi.fn(),
      onThreadStarted: vi.fn()
    }
    const runner = createCodexRunner(deps as never)
    await runner.send(chat({ chatId: 'c1' }), { text: 'one', attachments: [] })
    await runner.send(chat({ chatId: 'c2' }), { text: 'two', attachments: [] })
    expect(deps.client).toHaveBeenCalledTimes(2)
    runner.close('c1')
    expect(a.client.close).toHaveBeenCalledTimes(1)
    expect(b.client.close).not.toHaveBeenCalled()
  })

  it('reuses the chat client for the next send', async () => {
    const { deps, runner } = setup()
    await runner.send(chat(), { text: 'one', attachments: [] })
    await runner.send(started({ sessionId: 'T1' }), { text: 'two', attachments: [] })
    expect(deps.client).toHaveBeenCalledTimes(1)
  })
})

it('keeps optional prompts nonblocking and dismisses them on server exit', async () => {
  const { runner, deps, upserts, fake, lastUpsert } = setup()
  await runner.send(started(), { text: 'go', attachments: [] })
  const opts = deps.client.mock.calls[0][0]!
  const response = opts.onServerRequest!(
    'item/tool/requestUserInput',
    {
      threadId: 'S1',
      turnId: 'U1',
      itemId: 'optional',
      isBlocking: false,
      questions: [{ id: 'name', header: 'Name', question: 'Which name?', options: null }]
    },
    'optional-1'
  )
  const card = upserts().find((item) => item.kind === 'question')!
  expect(card.state).toBe('pending')
  expect(deps.emitStatus).toHaveBeenLastCalledWith('c1', 'busy')
  fake.client.closed = true
  opts.onClose!()
  await expect(response).resolves.toEqual({ answers: {} })
  expect(lastUpsert(card.id)).toMatchObject({ state: 'skipped' })
  expect(deps.emitStatus).toHaveBeenLastCalledWith('c1', 'idle')
})
