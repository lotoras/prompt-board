import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexItemToChat, codexTurnsToItems } from '../../src/main/codex/items'
import type { ChatItem } from '../../src/shared/types'

const fixture = JSON.parse(
  readFileSync(join(__dirname, '..', 'fixtures', 'codex', 'turn-stream.json'), 'utf8')
) as { notifications: { method: string; params: any }[]; history: any[] }

const TURN = fixture.history[0]
const USER_ID = '01a26eb9-f817-7ee2-8ca8-6c03678c352f'
const MSG1 = 'msg_0ff133a193688d78016b1e64dcf2d487d295b58b6dcc5ecb91'
const MSG2 = 'msg_0ff133a193688d78016b1e64e57b6487d28c97257ad55554af'
const EXEC1 = 'exec-feaf634b-332f-4c5e-a745-c68e8a771102'
const EXEC2 = 'exec-97450441-bd2e-4a7b-b3c9-86fe69a3b921'

type Tool = Extract<ChatItem, { kind: 'tool' }>

function cmd(over: Record<string, unknown> = {}) {
  return {
    type: 'commandExecution',
    id: 'exec-1',
    command: 'powershell.exe -Command "npm test"',
    cwd: 'C:\\work\\demo',
    status: 'completed',
    commandActions: [{ type: 'unknown', command: 'npm test' }],
    aggregatedOutput: '',
    exitCode: 0,
    durationMs: 10,
    ...over
  }
}

function only<T extends ChatItem['kind']>(items: ChatItem[], kind: T) {
  expect(items).toHaveLength(1)
  expect(items[0].kind).toBe(kind)
  return items[0] as Extract<ChatItem, { kind: T }>
}

// ---------------------------------------------------------------------------
// Recorded fixture
// ---------------------------------------------------------------------------

describe('codexTurnsToItems on the recorded history', () => {
  it('yields user, assistant, 2 Bash tools, assistant, turn-end', () => {
    const items = codexTurnsToItems(fixture.history)
    expect(items.map((i) => i.kind)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'assistant',
      'turn-end'
    ])
  })

  it('maps the user message', () => {
    const user = codexTurnsToItems(fixture.history)[0]
    expect(user).toMatchObject({
      kind: 'user',
      id: USER_ID,
      text: 'Run `dir` in the shell, then change the word hello in a.txt to bye. Reply in one short sentence.',
      directives: { codex: 'off', think: false },
      attachments: [],
      ts: 1797154011166
    })
  })

  it('maps both agent messages (commentary and final) to assistant items', () => {
    const items = codexTurnsToItems(fixture.history)
    expect(items[1]).toMatchObject({
      kind: 'assistant',
      id: MSG1,
      markdown: 'I’ll run `dir` first, then edit `a.txt`.'
    })
    expect(items[4]).toMatchObject({
      kind: 'assistant',
      id: MSG2,
      markdown: 'I ran `dir` and changed `hello` to `bye` in `a.txt`.'
    })
  })

  it('maps command executions to ok Bash tools with the action command and last output line', () => {
    const items = codexTurnsToItems(fixture.history)
    expect(items[2]).toMatchObject({
      kind: 'tool',
      id: EXEC1,
      name: 'Bash',
      summary: 'dir; Get-Content -LiteralPath a.txt -Raw',
      status: 'ok',
      result: 'hello'
    })
    expect(items[3]).toMatchObject({
      kind: 'tool',
      id: EXEC2,
      name: 'Bash',
      summary:
        "$p = (Resolve-Path a.txt).Path; [IO.File]::WriteAllText($p,[IO.File]::ReadAllText($p).Replace('hello','bye')); Get-Content a.txt",
      status: 'ok',
      result: 'bye'
    })
  })

  it('ends the turn with turn-end carrying the turn id and duration', () => {
    const items = codexTurnsToItems(fixture.history)
    expect(items[5]).toEqual({ kind: 'turn-end', id: `end-${TURN.id}`, durationMs: 13294 })
  })
})

describe('codexItemToChat on the recorded stream', () => {
  it('maps every item/completed to the same items as the history (without turn-end)', () => {
    const completed = fixture.notifications
      .filter((n) => n.method === 'item/completed')
      .flatMap((n) => codexItemToChat(n.params.item))
    expect(completed.map((i) => [i.kind, i.id])).toEqual([
      ['user', USER_ID],
      ['assistant', MSG1],
      ['tool', EXEC1],
      ['tool', EXEC2],
      ['assistant', MSG2]
    ])
  })

  it('returns nothing for an agentMessage that has no text yet (item/started)', () => {
    const started = fixture.notifications.find(
      (n) => n.method === 'item/started' && n.params.item.type === 'agentMessage'
    )
    expect(started).toBeDefined()
    expect(codexItemToChat(started!.params.item)).toEqual([])
  })

  it('maps a started command execution to a running tool', () => {
    const started = fixture.notifications.find(
      (n) => n.method === 'item/started' && n.params.item.type === 'commandExecution'
    )
    expect(started).toBeDefined()
    const tool = only(codexItemToChat(started!.params.item), 'tool')
    expect(tool).toMatchObject({ id: EXEC1, name: 'Bash', status: 'running' })
  })
})

// ---------------------------------------------------------------------------
// Hand-made items
// ---------------------------------------------------------------------------

describe('codexItemToChat userMessage', () => {
  it('joins text parts with a newline and lists local images as attachments', () => {
    const user = only(
      codexItemToChat({
        type: 'userMessage',
        id: 'u1',
        content: [
          { type: 'text', text: 'first', text_elements: [] },
          { type: 'localImage', path: 'C:/shots/screen.png' },
          { type: 'text', text: 'second', text_elements: [] }
        ],
        startedAtMs: 1000,
        completedAtMs: 1000
      }),
      'user'
    )
    expect(user).toMatchObject({
      id: 'u1',
      text: 'first\nsecond',
      directives: { codex: 'off', think: false },
      attachments: [{ name: 'screen.png', kind: 'image' }],
      ts: 1000
    })
  })
})

describe('codexItemToChat agentMessage / plan', () => {
  it('maps agent text to an assistant item', () => {
    expect(codexItemToChat({ type: 'agentMessage', id: 'a1', text: 'Done.' })).toEqual([
      expect.objectContaining({ kind: 'assistant', id: 'a1', markdown: 'Done.' })
    ])
  })

  it('maps a plan item to an assistant item', () => {
    expect(codexItemToChat({ type: 'plan', id: 'p1', text: '1. Read\n2. Edit' })).toEqual([
      expect.objectContaining({ kind: 'assistant', id: 'p1', markdown: '1. Read\n2. Edit' })
    ])
  })
})

describe('codexItemToChat reasoning', () => {
  it('joins summary then content with blank lines', () => {
    const t = only(
      codexItemToChat({
        type: 'reasoning',
        id: 'r1',
        summary: ['Summary A', 'Summary B'],
        content: ['Raw C']
      }),
      'thinking'
    )
    expect(t).toEqual({ kind: 'thinking', id: 'r1', text: 'Summary A\n\nSummary B\n\nRaw C' })
  })

  it('returns nothing for empty reasoning', () => {
    expect(codexItemToChat({ type: 'reasoning', id: 'r2', summary: [], content: [] })).toEqual([])
  })
})

describe('codexItemToChat commandExecution', () => {
  it('uses command when there are no command actions', () => {
    const tool = only(codexItemToChat(cmd({ commandActions: [], command: 'git status' })), 'tool')
    expect(tool.summary).toBe('git status')
  })

  it('treats a null exit code on completed as ok', () => {
    const tool = only(codexItemToChat(cmd({ exitCode: null, aggregatedOutput: 'fine\n' })), 'tool')
    expect(tool.status).toBe('ok')
    expect(tool.result).toBe('fine')
  })

  it('maps a failed command to error with the last non-empty output line', () => {
    const tool = only(
      codexItemToChat(
        cmd({
          status: 'failed',
          exitCode: 1,
          aggregatedOutput: 'line 1\r\n  error: boom  \r\n\r\n'
        })
      ),
      'tool'
    )
    expect(tool).toMatchObject({ name: 'Bash', status: 'error', result: 'error: boom' })
  })

  it('maps completed with a non-zero exit code to error', () => {
    const tool = only(codexItemToChat(cmd({ exitCode: 3, aggregatedOutput: 'bad\n' })), 'tool')
    expect(tool.status).toBe('error')
  })

  it('reports exit <code> on error with no output', () => {
    const a = only(
      codexItemToChat(cmd({ status: 'failed', exitCode: 2, aggregatedOutput: '' })),
      'tool'
    )
    expect(a.result).toBe('exit 2')
    const b = only(
      codexItemToChat(cmd({ status: 'failed', exitCode: 2, aggregatedOutput: null })),
      'tool'
    )
    expect(b.result).toBe('exit 2')
  })

  it('caps the result at 200 characters', () => {
    const long = 'x'.repeat(500)
    const tool = only(codexItemToChat(cmd({ aggregatedOutput: `${long}\n` })), 'tool')
    expect(tool.result!.length).toBeLessThanOrEqual(200)
    expect(tool.result!.startsWith('xxxxxxxxxx')).toBe(true)
  })
})

describe('codexItemToChat fileChange', () => {
  const change = {
    type: 'fileChange',
    id: 'fc1',
    status: 'completed',
    changes: [
      {
        path: 'C:\\work\\demo\\a.txt',
        kind: { type: 'update', move_path: null },
        diff: '@@ -1,2 +1,2 @@\n-hello\n+bye\n keep\n'
      },
      {
        path: 'C:\\work\\demo\\new.ts',
        kind: { type: 'add' },
        diff: '@@ -0,0 +1,2 @@\n+export const a = 1\n+export const b = 2\n'
      }
    ]
  }

  it('emits one tool per change with ids <id>:<index>', () => {
    const items = codexItemToChat(change) as Tool[]
    expect(items.map((i) => [i.kind, i.id])).toEqual([
      ['tool', 'fc1:0'],
      ['tool', 'fc1:1']
    ])
  })

  it('names an update Edit and an add Write, with the path as summary', () => {
    const [upd, add] = codexItemToChat(change) as Tool[]
    expect(upd).toMatchObject({ name: 'Edit', summary: 'C:\\work\\demo\\a.txt', status: 'ok' })
    expect(add).toMatchObject({ name: 'Write', summary: 'C:\\work\\demo\\new.ts', status: 'ok' })
  })

  it('parses the unified diff text', () => {
    const [upd, add] = codexItemToChat(change) as Tool[]
    expect(upd.diff).toBeDefined()
    expect(upd.diff).toMatchObject({ added: 1, removed: 1 })
    expect(upd.diff!.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'del', text: 'hello' }),
        expect.objectContaining({ type: 'add', text: 'bye' }),
        expect.objectContaining({ type: 'ctx', text: 'keep' })
      ])
    )
    expect(add.diff).toMatchObject({ added: 2, removed: 0 })
  })

  it('maps in-progress and failed changes to running and error', () => {
    const running = codexItemToChat({ ...change, status: 'inProgress' }) as Tool[]
    expect(running.map((t) => t.status)).toEqual(['running', 'running'])
    const failed = codexItemToChat({ ...change, status: 'failed' }) as Tool[]
    expect(failed.map((t) => t.status)).toEqual(['error', 'error'])
  })
})

describe('codexItemToChat mcpToolCall', () => {
  const mcp = {
    type: 'mcpToolCall',
    id: 'm1',
    server: 'github',
    tool: 'search_issues',
    status: 'completed',
    arguments: { q: 'bug' },
    result: null,
    error: null
  }

  it('names the tool mcp__<server>__<tool> with short JSON arguments', () => {
    const tool = only(codexItemToChat(mcp), 'tool')
    expect(tool).toMatchObject({
      id: 'm1',
      name: 'mcp__github__search_issues',
      summary: '{"q":"bug"}',
      status: 'ok'
    })
  })

  it('caps the arguments summary at 120 characters', () => {
    const tool = only(codexItemToChat({ ...mcp, arguments: { q: 'y'.repeat(400) } }), 'tool')
    expect(tool.summary.length).toBeLessThanOrEqual(120)
    expect(tool.summary.startsWith('{"q":"yyy')).toBe(true)
  })

  it('maps inProgress to running and failed to error', () => {
    expect(only(codexItemToChat({ ...mcp, status: 'inProgress' }), 'tool').status).toBe('running')
    expect(only(codexItemToChat({ ...mcp, status: 'failed' }), 'tool').status).toBe('error')
  })
})

describe('codexItemToChat webSearch / contextCompaction / unknown', () => {
  it('maps a web search to an ok WebSearch tool', () => {
    expect(
      codexItemToChat({
        type: 'webSearch',
        id: 'w1',
        query: 'vitest docs',
        action: null,
        results: null
      })
    ).toEqual([
      expect.objectContaining({
        kind: 'tool',
        id: 'w1',
        name: 'WebSearch',
        summary: 'vitest docs',
        status: 'ok'
      })
    ])
  })

  it('maps context compaction to a system item', () => {
    expect(codexItemToChat({ type: 'contextCompaction', id: 'cc1' })).toEqual([
      expect.objectContaining({ kind: 'system', id: 'cc1', text: 'Context compacted' })
    ])
  })

  it.each([
    ['an unknown type', { type: 'somethingNew', id: 'x1' }],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'agentMessage'],
    ['an empty object', {}]
  ])('returns nothing for %s', (_label, input) => {
    expect(codexItemToChat(input)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// codexTurnsToItems: turn ends and failures
// ---------------------------------------------------------------------------

describe('codexTurnsToItems turn status', () => {
  const turn = (over: Record<string, unknown>) => ({
    id: 'U',
    items: [{ type: 'agentMessage', id: 'a', text: 'hi' }],
    status: 'completed',
    error: null,
    durationMs: 100,
    ...over
  })

  it('keeps turns in order, each followed by its turn-end', () => {
    const items = codexTurnsToItems([
      turn({ id: 'U1', items: [{ type: 'agentMessage', id: 'a1', text: 'one' }], durationMs: 10 }),
      turn({ id: 'U2', items: [{ type: 'agentMessage', id: 'a2', text: 'two' }], durationMs: 20 })
    ])
    expect(items).toEqual([
      expect.objectContaining({ kind: 'assistant', id: 'a1' }),
      { kind: 'turn-end', id: 'end-U1', durationMs: 10 },
      expect.objectContaining({ kind: 'assistant', id: 'a2' }),
      { kind: 'turn-end', id: 'end-U2', durationMs: 20 }
    ])
  })

  it('adds turn-end for an interrupted turn', () => {
    const items = codexTurnsToItems([turn({ id: 'U3', status: 'interrupted' })])
    expect(items.at(-1)).toMatchObject({ kind: 'turn-end', id: 'end-U3' })
  })

  it('adds no turn-end for a turn still in progress', () => {
    const items = codexTurnsToItems([turn({ id: 'U4', status: 'inProgress', durationMs: null })])
    expect(items.some((i) => i.kind === 'turn-end')).toBe(false)
    expect(items).toEqual([expect.objectContaining({ kind: 'assistant', id: 'a' })])
  })

  it('adds an error system item for a failed turn with an error message', () => {
    const items = codexTurnsToItems([
      turn({
        id: 'U5',
        status: 'failed',
        error: { message: 'Quota exceeded', codexErrorInfo: null, additionalDetails: null }
      })
    ])
    expect(items[0]).toMatchObject({ kind: 'assistant', id: 'a' })
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'system',
        id: 'err-U5',
        tone: 'error',
        text: expect.stringContaining('Quota exceeded')
      })
    )
    expect(items.some((i) => i.kind === 'turn-end')).toBe(false)
  })

  it('returns nothing for garbage turns', () => {
    expect(codexTurnsToItems([])).toEqual([])
    expect(codexTurnsToItems([null, 'x', 42] as unknown[])).toEqual([])
  })
})
