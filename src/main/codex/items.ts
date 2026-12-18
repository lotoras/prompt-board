import { parsePatch } from 'diff'
import { basename } from 'path'
import type { ChatItem, DiffBlock, DiffLine, ToolStatus } from '../../shared/types'
import { diffForWrite, diffFromPatch } from '../chat/diff'

/**
 * Pure mapping of Codex app-server thread items and turns (see `codex app-server
 * generate-ts`: `ThreadItem`, `Turn`) to the chat items the renderer shows.
 */

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

const RESULT_MAX = 200
const ARGS_MAX = 120

function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1] ?? ''
  return last.length > RESULT_MAX ? last.slice(0, RESULT_MAX - 1) + '…' : last
}

function shorten(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function statusOf(raw: unknown, failed = false): ToolStatus {
  if (raw === 'inProgress') return 'running'
  if (raw === 'completed' && !failed) return 'ok'
  return 'error'
}

function userItem(item: Obj): ChatItem[] {
  const content = Array.isArray(item.content) ? item.content.filter(isObj) : []
  const text = content
    .filter((c) => c.type === 'text')
    .map((c) => str(c.text))
    .join('\n')
  const attachments = content
    .filter((c) => c.type === 'localImage' || c.type === 'image')
    .map((c) => ({
      name: c.type === 'localImage' ? basename(str(c.path)) : 'image',
      kind: 'image' as const
    }))
  return [
    {
      kind: 'user',
      id: str(item.id),
      text,
      directives: { codex: 'off', think: false },
      attachments,
      ...(typeof item.startedAtMs === 'number' ? { ts: item.startedAtMs } : {})
    }
  ]
}

function commandItem(item: Obj): ChatItem[] {
  const actions = Array.isArray(item.commandActions) ? item.commandActions.filter(isObj) : []
  const summary = str(actions[0]?.command) || str(item.command)
  const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null
  const failed = exitCode !== null && exitCode !== 0
  const status = statusOf(item.status, failed)
  const output = lastLine(str(item.aggregatedOutput))
  const result =
    output || (status === 'error' && exitCode !== null ? `exit ${exitCode}` : undefined)
  return [
    {
      kind: 'tool',
      id: str(item.id),
      name: 'Bash',
      summary,
      status,
      ...(result ? { result } : {})
    }
  ]
}

function removalDiff(file: string, content: string): DiffBlock {
  const all = content ? content.replace(/\r?\n$/, '').split('\n') : []
  const lines: DiffLine[] = all.map((text, i) => ({ type: 'del', text, oldNo: i + 1 }))
  return { file, added: 0, removed: all.length, lines }
}

function changeDiff(file: string, kind: string, text: string): DiffBlock {
  if (/^@@ /m.test(text)) {
    const hunks = parsePatch(text).flatMap((p) => p.hunks)
    return diffFromPatch(file, hunks)
  }
  // Without hunks the text is the whole file (an added or deleted file).
  return kind === 'delete' ? removalDiff(file, text) : diffForWrite(file, text)
}

function fileChangeItems(item: Obj): ChatItem[] {
  const changes = Array.isArray(item.changes) ? item.changes.filter(isObj) : []
  const status = statusOf(item.status)
  return changes.map((change, i) => {
    const file = str(change.path)
    const kind = isObj(change.kind) ? str(change.kind.type) : ''
    return {
      kind: 'tool',
      id: `${str(item.id)}:${i}`,
      name: kind === 'add' ? 'Write' : 'Edit',
      summary: file,
      status,
      diff: changeDiff(file, kind, str(change.diff))
    }
  })
}

function mcpItem(item: Obj): ChatItem[] {
  let args = ''
  try {
    args = item.arguments === undefined ? '' : JSON.stringify(item.arguments)
  } catch {
    args = ''
  }
  const error = isObj(item.error) ? str(item.error.message) : ''
  return [
    {
      kind: 'tool',
      id: str(item.id),
      name: `mcp__${str(item.server)}__${str(item.tool)}`,
      summary: shorten(args === '{}' || args === 'null' ? '' : args, ARGS_MAX),
      status: statusOf(item.status),
      ...(error ? { result: lastLine(error) } : {})
    }
  ]
}

function webSearchItem(item: Obj): ChatItem[] {
  const action = isObj(item.action) ? item.action : {}
  const query =
    str(item.query) ||
    str(action.query) ||
    (Array.isArray(action.queries) ? action.queries.map(str).filter(Boolean).join(', ') : '') ||
    str(action.url)
  return [{ kind: 'tool', id: str(item.id), name: 'WebSearch', summary: query, status: 'ok' }]
}

/** One Codex thread item → 0..n chat items. */
export function codexItemToChat(item: unknown): ChatItem[] {
  if (!isObj(item) || typeof item.id !== 'string') return []
  switch (item.type) {
    case 'userMessage':
      return userItem(item)
    case 'agentMessage':
    case 'plan': {
      const markdown = str(item.text)
      return markdown ? [{ kind: 'assistant', id: item.id, markdown }] : []
    }
    case 'reasoning': {
      const parts = [
        ...(Array.isArray(item.summary) ? item.summary.map(str) : []),
        ...(Array.isArray(item.content) ? item.content.map(str) : [])
      ].filter((p) => p.trim())
      return parts.length ? [{ kind: 'thinking', id: item.id, text: parts.join('\n\n') }] : []
    }
    case 'commandExecution':
      return commandItem(item)
    case 'fileChange':
      return fileChangeItems(item)
    case 'mcpToolCall':
      return mcpItem(item)
    case 'webSearch':
      return webSearchItem(item)
    case 'contextCompaction':
      return [{ kind: 'system', id: item.id, text: 'Context compacted' }]
    default:
      return []
  }
}

/** The end-of-turn items: `turn-end` for a finished turn, plus an error line for a failed one. */
export function codexTurnEndItems(turn: unknown): ChatItem[] {
  if (!isObj(turn) || typeof turn.id !== 'string') return []
  const out: ChatItem[] = []
  const error = isObj(turn.error) ? str(turn.error.message) : ''
  if (turn.status === 'failed' && error) {
    out.push({ kind: 'system', id: `err-${turn.id}`, tone: 'error', text: error })
  }
  if (turn.status === 'completed' || turn.status === 'interrupted') {
    out.push({
      kind: 'turn-end',
      id: `end-${turn.id}`,
      durationMs: typeof turn.durationMs === 'number' ? turn.durationMs : 0
    })
  }
  return out
}

/** A thread's history (turns with `itemsView: 'full'`, oldest first) → chat items. */
export function codexTurnsToItems(turns: unknown[]): ChatItem[] {
  const out: ChatItem[] = []
  for (const turn of turns) {
    if (!isObj(turn)) continue
    const items = Array.isArray(turn.items) ? turn.items : []
    for (const item of items) out.push(...codexItemToChat(item))
    out.push(...codexTurnEndItems(turn))
  }
  return out
}
