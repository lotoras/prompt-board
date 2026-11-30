/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/explicit-function-return-type */
import { describe, expect, it, vi } from 'vitest'
import {
  MASTER_PROJECT_KEY,
  MASTER_TOOL_NAMES,
  buildMasterServer,
  createEventWatcher,
  createMasterTools,
  describePending,
  isMasterChat,
  masterAllowedTools,
  masterQueryOptions,
  masterSystemPrompt,
  resolveProject,
  type EventWatcherDeps,
  type MasterService,
  type MasterSessionInfo
} from '../../src/main/chat/master'

// ---------------------------------------------------------------------------
// Event watcher
// ---------------------------------------------------------------------------

function watcherHarness(over: Partial<EventWatcherDeps> = {}) {
  const pushed: string[] = []
  const timers: { fn: () => void | Promise<void>; ms: number }[] = []
  let clock = 1000
  const deps: EventWatcherDeps = {
    isActiveTab: () => false,
    push: (text) => {
      pushed.push(text)
    },
    summary: (chatId) => `result of ${chatId}`,
    now: () => clock,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
    },
    ...over
  }
  const watcher = createEventWatcher(deps)
  return {
    watcher,
    pushed,
    timers,
    advance: (ms: number) => {
      clock += ms
    },
    /** Runs the oldest timer that has not run yet. */
    fire: async () => {
      const t = timers.shift()
      if (t) await t.fn()
    },
    /** Lets the message that goes out at once (a promise chain) finish. */
    settle: () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

const child = (n: number, over: Record<string, unknown> = {}) => ({
  chatId: `chat-${n}`,
  projectKey: 'c:/work/newco-app',
  projectName: 'newco-app',
  title: `Task ${n}`,
  ...over
})

describe('isMasterChat', () => {
  it('is true only for the master project key', () => {
    expect(MASTER_PROJECT_KEY).toBe('__master__')
    expect(isMasterChat({ projectKey: MASTER_PROJECT_KEY })).toBe(true)
    expect(isMasterChat({ projectKey: 'c:/work/newco-app' })).toBe(false)
  })
})

describe('createEventWatcher', () => {
  it('reports busy -> waiting as a "needs you" line at once and opens a 5-second window', async () => {
    const h = watcherHarness()
    h.watcher.onStatus(child(1), 'busy', 'waiting', 'Which database?')
    await h.settle()
    expect(h.pushed).toEqual([
      '[session event] newco-app · Task 1 needs you: Which database? [chat:chat-1]'
    ])
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0].ms).toBe(5000)
    // The window closes with nothing more to send.
    await h.fire()
    expect(h.pushed).toHaveLength(1)
  })

  it('reports busy -> idle as a "finished" line with the cut summary', async () => {
    const h = watcherHarness({
      summary: async () => 'Done.\nAll 12 tests pass. ' + 'x'.repeat(900)
    })
    h.watcher.onStatus(child(2), 'busy', 'idle')
    await h.settle()
    expect(h.pushed).toHaveLength(1)
    const line = h.pushed[0]
    expect(
      line.startsWith('[session event] newco-app · Task 2 finished: Done. All 12 tests pass.')
    ).toBe(true)
    expect(line.endsWith('[chat:chat-2]')).toBe(true)
    expect(line).not.toContain('\n')
    expect(line.length).toBeLessThan(450)
  })

  it('ignores every other transition', async () => {
    const h = watcherHarness()
    h.watcher.onStatus(child(1), 'idle', 'busy')
    h.watcher.onStatus(child(1), 'waiting', 'busy')
    h.watcher.onStatus(child(1), 'waiting', 'idle')
    h.watcher.onStatus(child(1), 'idle', 'idle')
    h.watcher.onStatus(child(1), 'busy', 'busy')
    h.watcher.onStatus(child(1), 'idle', 'waiting', 'x')
    expect(h.timers).toHaveLength(0)
    expect(h.pushed).toEqual([])
  })

  it('never reports the master chat itself', async () => {
    const h = watcherHarness()
    const master = { chatId: 'm', projectKey: MASTER_PROJECT_KEY, title: 'Master' }
    h.watcher.onStatus(master, 'busy', 'idle')
    h.watcher.onStatus(master, 'busy', 'waiting', 'x')
    expect(h.timers).toHaveLength(0)
    expect(h.pushed).toEqual([])
  })

  it('skips the tab the user is looking at', async () => {
    const h = watcherHarness({ isActiveTab: (chatId) => chatId === 'chat-1' })
    h.watcher.onStatus(child(1), 'busy', 'waiting', 'x')
    h.watcher.onStatus(child(1), 'busy', 'idle')
    expect(h.timers).toHaveLength(0)
    h.watcher.onStatus(child(2), 'busy', 'idle')
    await h.settle()
    expect(h.pushed).toHaveLength(1)
    expect(h.pushed[0]).toContain('Task 2')
  })

  it('sends the first event at once and the rest of the 5-second window as one message', async () => {
    const h = watcherHarness()
    h.watcher.onStatus(child(1), 'busy', 'waiting', 'plan')
    h.advance(2000)
    h.watcher.onStatus(child(2), 'busy', 'idle')
    h.advance(2000)
    h.watcher.onStatus(child(3), 'busy', 'idle')
    await h.settle()
    expect(h.timers).toHaveLength(1)
    expect(h.pushed).toHaveLength(1)
    expect(h.pushed[0]).toContain('Task 1 needs you')
    expect(h.pushed[0]).not.toContain('\n')
    await h.fire()
    expect(h.pushed).toHaveLength(2)
    const lines = h.pushed[1].split('\n')
    expect(lines).toHaveLength(2)
    for (const line of lines) expect(line.startsWith('[session event] ')).toBe(true)
    expect(lines[0]).toContain('Task 2 finished')
    expect(lines[1]).toContain('Task 3 finished')
  })

  it('starts a new message for an event after the window', async () => {
    const h = watcherHarness()
    h.watcher.onStatus(child(1), 'busy', 'idle')
    await h.settle()
    await h.fire()
    h.advance(6000)
    h.watcher.onStatus(child(2), 'busy', 'idle')
    await h.settle()
    expect(h.timers).toHaveLength(1)
    expect(h.pushed).toHaveLength(2)
    expect(h.pushed[1]).toContain('Task 2')
  })

  it('keeps one event on one line when the question has line breaks', async () => {
    const h = watcherHarness()
    h.watcher.onStatus(child(1), 'busy', 'waiting', 'Which one?\n- A\n- B')
    await h.settle()
    expect(h.pushed[0]).toBe(
      '[session event] newco-app · Task 1 needs you: Which one? - A - B [chat:chat-1]'
    )
  })

  it('still sends the other lines when one summary fails', async () => {
    const h = watcherHarness({
      summary: (chatId) => {
        if (chatId === 'chat-1') throw new Error('no transcript')
        return 'ok'
      }
    })
    h.watcher.onStatus(child(1), 'busy', 'idle')
    h.watcher.onStatus(child(2), 'busy', 'idle')
    await h.settle()
    await h.fire()
    expect(h.pushed).toHaveLength(2)
    expect(h.pushed[0]).toContain('Task 1 finished: (no text)')
    expect(h.pushed[1]).toContain('Task 2 finished: ok')
  })
})

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const SESSIONS: MasterSessionInfo[] = [
  {
    chatId: 'chat-1',
    project: 'newco-app',
    title: 'Fix invoice test',
    status: 'waiting',
    waitingFor: 'question',
    updatedAt: 1_000_000 - 3 * 60_000,
    model: 'opus',
    external: false
  },
  {
    chatId: 'ext:abc',
    project: 'ai-brain',
    title: 'Hook cleanup',
    status: 'busy',
    updatedAt: 1_000_000 - 30_000,
    model: 'claude-fable-5-2',
    external: true
  }
]

function fakeService(over: Partial<MasterService> = {}): MasterService {
  return {
    listSessions: vi.fn(async () => SESSIONS),
    startSession: vi.fn(async () => ({
      chatId: 'chat-9',
      title: 'Fix the test',
      project: 'newco-app'
    })),
    sendToSession: vi.fn(async () => 'sent' as const),
    answerSession: vi.fn(async () => 'Answered the question.'),
    sessionSummary: vi.fn(async () => ({ text: 'All done. ' + 'y'.repeat(900), changedFiles: 3 })),
    userSpoke: vi.fn(() => true),
    ...over
  }
}

describe('createMasterTools', () => {
  it('has exactly the five tools', () => {
    const tools = createMasterTools(fakeService())
    expect(Object.keys(tools).sort()).toEqual([...MASTER_TOOL_NAMES].sort())
    expect(MASTER_TOOL_NAMES).toHaveLength(5)
    expect(masterAllowedTools()).toEqual(MASTER_TOOL_NAMES.map((n) => `mcp__master__${n}`))
  })

  it('list_sessions gives one line per session with project, title, status, age and model', async () => {
    const tools = createMasterTools(fakeService(), () => 1_000_000)
    const text = await tools.list_sessions({})
    const lines = text.split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('newco-app')
    expect(lines[0]).toContain('Fix invoice test')
    expect(lines[0]).toContain('waiting (question)')
    expect(lines[0]).toContain('3m')
    expect(lines[0]).toContain('opus')
    expect(lines[0]).toContain('chat-1')
    expect(lines[1]).toContain('busy')
    expect(lines[1]).toContain('read-only')
    expect(lines[1]).toContain('ext:abc')
  })

  it('list_sessions says so when nothing is open', async () => {
    const tools = createMasterTools(fakeService({ listSessions: async () => [] }))
    expect(await tools.list_sessions({})).toBe('No sessions.')
  })

  it('start_session passes the input on and returns the chat id and a link', async () => {
    const service = fakeService()
    const tools = createMasterTools(service)
    const text = await tools.start_session({
      projectKey: 'newco-app',
      prompt: 'Fix the failing invoice test',
      model: 'sonnet',
      effort: 'low',
      worktree: true
    })
    expect(service.startSession).toHaveBeenCalledWith({
      projectKey: 'newco-app',
      prompt: 'Fix the failing invoice test',
      model: 'sonnet',
      effort: 'low',
      worktree: true
    })
    expect(text).toContain('chat-9')
    expect(text).toContain('[Fix the test](#chat=chat-9)')
  })

  it('start_session leaves model and effort out when the model gave none', async () => {
    const service = fakeService()
    await createMasterTools(service).start_session({ projectKey: 'newco-app', prompt: 'Do it' })
    expect(service.startSession).toHaveBeenCalledWith({ projectKey: 'newco-app', prompt: 'Do it' })
  })

  it('returns a service error as plain text', async () => {
    const service = fakeService({
      startSession: async () => {
        throw new Error('Unknown project: nope')
      }
    })
    const text = await createMasterTools(service).start_session({ projectKey: 'nope', prompt: 'x' })
    expect(text).toBe('Error: Unknown project: nope')
  })

  it('send_to_session reports sent or queued', async () => {
    const service = fakeService()
    const tools = createMasterTools(service)
    expect(await tools.send_to_session({ chatId: 'chat-1', text: 'go on' })).toContain('Sent')
    expect(service.sendToSession).toHaveBeenCalledWith('chat-1', 'go on')
    const queued = createMasterTools(fakeService({ sendToSession: async () => 'queued' }))
    expect(await queued.send_to_session({ chatId: 'chat-1', text: 'go on' })).toContain('Queued')
  })

  it('refuses send and answer for an external session', async () => {
    const service = fakeService()
    const tools = createMasterTools(service)
    const sent = await tools.send_to_session({ chatId: 'ext:abc', text: 'hi' })
    const answered = await tools.answer_session({ chatId: 'ext:abc', approve: true })
    expect(sent).toContain('read-only')
    expect(answered).toContain('read-only')
    expect(service.sendToSession).not.toHaveBeenCalled()
    expect(service.answerSession).not.toHaveBeenCalled()
  })

  it('answer_session passes the user reply on', async () => {
    const service = fakeService()
    const tools = createMasterTools(service)
    const text = await tools.answer_session({
      chatId: 'chat-1',
      answers: { 'Which database?': 'Postgres' }
    })
    expect(service.answerSession).toHaveBeenCalledWith('chat-1', {
      answers: { 'Which database?': 'Postgres' }
    })
    expect(text).toBe('Answered the question.')
    await tools.answer_session({ chatId: 'chat-1', approve: false, message: 'Use a branch' })
    expect(service.answerSession).toHaveBeenLastCalledWith('chat-1', {
      approve: false,
      message: 'Use a branch'
    })
  })

  it('answer_session refuses when the user did not speak in this turn', async () => {
    const service = fakeService({ userSpoke: () => false })
    const text = await createMasterTools(service).answer_session({
      chatId: 'chat-1',
      approve: true
    })
    expect(service.answerSession).not.toHaveBeenCalled()
    expect(text).toMatch(/^Refused/)
    expect(text).toContain('user')
  })

  it('answer_session needs an answer', async () => {
    const service = fakeService()
    const text = await createMasterTools(service).answer_session({ chatId: 'chat-1' })
    expect(service.answerSession).not.toHaveBeenCalled()
    expect(text).toMatch(/^Error/)
  })

  it('session_summary cuts the text to about 600 characters and adds the file count', async () => {
    const service = fakeService()
    const text = await createMasterTools(service).session_summary({ chatId: 'ext:abc' })
    expect(service.sessionSummary).toHaveBeenCalledWith('ext:abc')
    expect(text.startsWith('All done. yyy')).toBe(true)
    expect(text).toContain('3 changed files')
    expect(text.length).toBeLessThan(680)
  })

  it('session_summary says so when there is no text yet', async () => {
    const service = fakeService({ sessionSummary: async () => ({ text: '', changedFiles: 0 }) })
    const text = await createMasterTools(service).session_summary({ chatId: 'chat-1' })
    expect(text).toContain('No assistant text yet')
  })
})

describe('describePending', () => {
  it('gives a question with its options', () => {
    const text = describePending({
      kind: 'question',
      input: {
        questions: [
          { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
          { question: 'Add tests?', options: [] }
        ]
      }
    })
    expect(text).toBe('a question: Which database? (options: Postgres / SQLite); Add tests?')
  })

  it('gives a plan and a permission', () => {
    expect(describePending({ kind: 'plan', input: { plan: '# Plan\n1. Fix the test' } })).toBe(
      'a plan to approve: # Plan 1. Fix the test'
    )
    expect(
      describePending({
        kind: 'permission',
        input: { command: 'npm test' },
        title: 'Claude wants to run npm test',
        summary: 'npm test'
      })
    ).toBe('a permission: Claude wants to run npm test: npm test')
  })
})

describe('resolveProject', () => {
  const projects = [
    { projectKey: 'c:/work/newco-app', name: 'NewCo App', basePath: 'C:\\work\\newco-app' },
    { projectKey: 'c:/work/ai-brain', name: 'ai-brain', basePath: 'C:\\work\\ai-brain' }
  ]

  it('finds a project by key, by name (any case) or by folder name', () => {
    expect(resolveProject(projects, 'c:/work/ai-brain')?.name).toBe('ai-brain')
    expect(resolveProject(projects, 'newco app')?.projectKey).toBe('c:/work/newco-app')
    expect(resolveProject(projects, 'newco-app')?.projectKey).toBe('c:/work/newco-app')
    expect(resolveProject(projects, 'C:\\work\\ai-brain')?.name).toBe('ai-brain')
  })

  it('returns undefined for an unknown project', () => {
    expect(resolveProject(projects, 'other')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// System prompt + query options + MCP server
// ---------------------------------------------------------------------------

describe('masterSystemPrompt', () => {
  const text = masterSystemPrompt([
    { projectKey: 'c:/work/newco-app', name: 'newco-app', basePath: 'C:\\work\\newco-app' },
    { projectKey: 'c:/work/ai-brain', name: 'ai-brain', basePath: 'C:\\work\\ai-brain' }
  ])

  it('states the role and the short-lines rule', () => {
    expect(text).toContain('master chat')
    expect(text).toMatch(/one or two short lines/i)
    expect(text).toMatch(/at most 3 lines/i)
  })

  it('lists every project with name, key and path', () => {
    expect(text).toContain('- newco-app (key: c:/work/newco-app, path: C:\\work\\newco-app)')
    expect(text).toContain('- ai-brain (key: c:/work/ai-brain, path: C:\\work\\ai-brain)')
  })

  it('forbids answering for the user and explains events and links', () => {
    expect(text).toMatch(/never answer .* yourself/i)
    expect(text).toContain('[session event]')
    expect(text).toContain('(#chat=<chatId>)')
    for (const name of MASTER_TOOL_NAMES) expect(text).toContain(name)
  })

  it('says so when there is no project', () => {
    expect(masterSystemPrompt([])).toContain('(no projects yet)')
  })
})

describe('masterQueryOptions', () => {
  const server = { type: 'sdk', name: 'master' }
  const options = masterQueryOptions(server, 'APPENDED')

  it('loads no settings and only the master MCP server', () => {
    expect(options.settingSources).toEqual([])
    expect(options.mcpServers).toEqual({ master: server })
    expect(options.strictMcpConfig).toBe(true)
  })

  it('offers no built-in tool and auto-allows only the five master tools', () => {
    expect(options.tools).toEqual([])
    expect(options.allowedTools).toEqual(masterAllowedTools())
    expect(options.disallowedTools).toEqual(
      expect.arrayContaining(['Bash', 'Read', 'Edit', 'Write'])
    )
  })

  it('has no Chrome connection but keeps the delivery echo', () => {
    expect(options.extraArgs).toEqual({ 'replay-user-messages': null })
  })

  it('appends the master prompt to the Claude Code preset', () => {
    expect(options.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'APPENDED'
    })
  })
})

describe('buildMasterServer', () => {
  it('registers the five tools on a server named "master" and returns text content', async () => {
    const defined: {
      name: string
      description: string
      shape: Record<string, unknown>
      handler: (a: any) => Promise<any>
    }[] = []
    const sdk = {
      tool: (
        name: string,
        description: string,
        shape: Record<string, unknown>,
        handler: (a: any) => Promise<any>
      ) => {
        const def = { name, description, shape, handler }
        defined.push(def)
        return def
      },
      createSdkMcpServer: vi.fn((o: Record<string, unknown>) => ({ type: 'sdk', ...o }))
    }
    // A stand-in for zod: every builder returns a chainable marker.
    const mark = (): any => new Proxy(() => mark(), { get: () => () => mark() })
    const z = mark()
    const tools = createMasterTools(fakeService({ listSessions: async () => [] }))
    const server = buildMasterServer(sdk, z, tools) as Record<string, any>

    expect(sdk.createSdkMcpServer).toHaveBeenCalledTimes(1)
    expect(server.name).toBe('master')
    expect(server.alwaysLoad).toBe(true)
    expect(defined.map((d) => d.name).sort()).toEqual([...MASTER_TOOL_NAMES].sort())
    for (const d of defined) expect(d.description.length).toBeGreaterThan(10)
    const list = defined.find((d) => d.name === 'list_sessions')!
    expect(await list.handler({})).toEqual({ content: [{ type: 'text', text: 'No sessions.' }] })
    const start = defined.find((d) => d.name === 'start_session')!
    expect(Object.keys(start.shape).sort()).toEqual([
      'effort',
      'model',
      'projectKey',
      'prompt',
      'worktree'
    ])
  })
})
