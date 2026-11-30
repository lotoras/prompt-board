/**
 * The master chat: one pinned chat that starts sessions in the projects and gets a short event
 * when a session needs the user or is done. Everything here is pure and injectable; the chat
 * service supplies the real `MasterService` and the timers.
 */
import { CHAT_LINK_PREFIX, SESSION_EVENT_PREFIX } from '../../shared/chat'
import {
  MASTER_PROJECT_KEY,
  type ChatMeta,
  type EffortLevel,
  type SessionStatus
} from '../../shared/types'

export { MASTER_PROJECT_KEY }

export const MASTER_SERVER_NAME = 'master'
export const MASTER_TOOL_NAMES = [
  'list_sessions',
  'start_session',
  'send_to_session',
  'answer_session',
  'session_summary'
] as const
export type MasterToolName = (typeof MASTER_TOOL_NAMES)[number]

export const MASTER_TITLE = 'Master'
export const MASTER_MODEL = 'sonnet'
export const MASTER_EFFORT: EffortLevel = 'low'

const EVENT_BATCH_MS = 5000
const EVENT_TEXT_MAX = 300
const SUMMARY_MAX = 600
const EXTERNAL_PREFIX = 'ext:'

export function isMasterChat(chat: Pick<ChatMeta, 'projectKey'>): boolean {
  return chat.projectKey === MASTER_PROJECT_KEY
}

/** The names the model sees: `mcp__master__<tool>`. */
export function masterAllowedTools(): string[] {
  return MASTER_TOOL_NAMES.map((name) => `mcp__${MASTER_SERVER_NAME}__${name}`)
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

function chatLink(chatId: string, title: string): string {
  return `[${title.replace(/[[\]]/g, '')}](${CHAT_LINK_PREFIX}${chatId})`
}

// ---------------------------------------------------------------------------
// Event watcher
// ---------------------------------------------------------------------------

export interface EventWatcherDeps {
  /** True when the user is looking at this chat right now (its tab is open and the window has focus). */
  isActiveTab(chatId: string): boolean
  /** Sends one message (one line per event) into the master chat. */
  push(text: string): void | Promise<void>
  /** Last assistant text of the chat. */
  summary(chatId: string): string | Promise<string>
  now(): number
  setTimer(fn: () => void | Promise<void>, ms: number): unknown
}

export type WatchedChat = Pick<ChatMeta, 'chatId' | 'projectKey' | 'title'> & {
  projectName?: string
}

export interface EventWatcher {
  onStatus(chat: WatchedChat, prev: SessionStatus, next: SessionStatus, waitingFor?: string): void
}

export function createEventWatcher(deps: EventWatcherDeps): EventWatcher {
  let batch: { openedAt: number; lines: Promise<string>[] } | null = null

  async function flush(target: { lines: Promise<string>[] }): Promise<void> {
    if (batch === target) batch = null
    const lines = await Promise.all(target.lines)
    if (lines.length) await deps.push(lines.join('\n'))
  }

  // The first event goes out at once and opens a window; the events that follow inside the window
  // go out together when it closes, so a burst costs two master turns, not one per event.
  function add(line: Promise<string>): void {
    // A timer that fired late must not merge events that are more than one window apart.
    if (batch && deps.now() - batch.openedAt >= EVENT_BATCH_MS) void flush(batch)
    if (!batch) {
      const opened = { openedAt: deps.now(), lines: [] as Promise<string>[] }
      batch = opened
      deps.setTimer(() => flush(opened), EVENT_BATCH_MS)
      void line.then((text) => deps.push(text))
      return
    }
    batch.lines.push(line)
  }

  return {
    onStatus(chat, prev, next, waitingFor) {
      if (prev !== 'busy' || (next !== 'waiting' && next !== 'idle')) return
      // Without this the master's own busy -> idle would raise an event into itself, in a loop.
      if (isMasterChat(chat)) return
      if (deps.isActiveTab(chat.chatId)) return
      const head = `${SESSION_EVENT_PREFIX} ${chat.projectName ?? chat.projectKey} · ${oneLine(chat.title, 80)}`
      const tail = `[chat:${chat.chatId}]`
      if (next === 'waiting') {
        const what = oneLine(waitingFor ?? '', EVENT_TEXT_MAX) || 'your input'
        add(Promise.resolve(`${head} needs you: ${what} ${tail}`))
        return
      }
      add(
        Promise.resolve()
          .then(() => deps.summary(chat.chatId))
          .catch(() => '')
          .then(
            (text) => `${head} finished: ${oneLine(text, EVENT_TEXT_MAX) || '(no text)'} ${tail}`
          )
      )
    }
  }
}

/** A pending question, plan or permission in words, for the "needs you" line and the session list. */
export function describePending(request: {
  kind: 'question' | 'plan' | 'permission'
  input: Record<string, unknown>
  title?: string
  summary?: string
}): string {
  if (request.kind === 'plan') {
    return `a plan to approve: ${oneLine(String(request.input.plan ?? ''), 200)}`
  }
  if (request.kind === 'permission') {
    const what = [request.title, request.summary].filter(Boolean).join(': ')
    return `a permission: ${what || 'a tool call'}`
  }
  const questions = Array.isArray(request.input.questions) ? request.input.questions : []
  const parts = questions.map((q: { question?: unknown; options?: unknown }) => {
    const labels = (Array.isArray(q.options) ? q.options : [])
      .map((o: { label?: unknown }) => String(o?.label ?? ''))
      .filter(Boolean)
    return `${String(q.question ?? '')}${labels.length ? ` (options: ${labels.join(' / ')})` : ''}`
  })
  return `a question: ${parts.join('; ') || 'see the tab'}`
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface MasterSessionInfo {
  chatId: string
  /** Project name. */
  project: string
  title: string
  status: SessionStatus
  waitingFor?: string
  updatedAt: number
  model: string
  /** Started outside this app, or running in another terminal: list and summary only. */
  external: boolean
}

export interface StartSessionInput {
  /** Project key, name or folder. */
  projectKey: string
  prompt: string
  model?: string
  effort?: EffortLevel
  worktree?: boolean
}

/** The user's reply to a pending question (`answers`), plan or permission (`approve`). */
export interface MasterAnswer {
  answers?: Record<string, string>
  approve?: boolean
  message?: string
}

export interface MasterService {
  listSessions(): Promise<MasterSessionInfo[]>
  startSession(
    input: StartSessionInput
  ): Promise<{ chatId: string; title: string; project: string }>
  sendToSession(chatId: string, text: string): Promise<'sent' | 'queued'>
  answerSession(chatId: string, answer: MasterAnswer): Promise<string>
  sessionSummary(chatId: string): Promise<{ text: string; changedFiles: number }>
  /** True while the master works on a message the user typed (not on a session event). */
  userSpoke(): boolean
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolArgs = Record<string, any>
export type MasterTools = Record<MasterToolName, (args: ToolArgs) => Promise<string>>

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

const READ_ONLY =
  'This session runs outside prompt-board. It is read-only here: list and summary only.'

export function createMasterTools(
  service: MasterService,
  now: () => number = Date.now
): MasterTools {
  const tools: MasterTools = {
    async list_sessions() {
      const sessions = await service.listSessions()
      if (sessions.length === 0) return 'No sessions.'
      return sessions
        .map((s) =>
          [
            s.project,
            s.title,
            s.status + (s.waitingFor ? ` (${oneLine(s.waitingFor, 120)})` : ''),
            `${age(now() - s.updatedAt)} ago`,
            s.model || 'unknown model',
            ...(s.external ? ['read-only'] : []),
            `chatId ${s.chatId}`
          ].join(' · ')
        )
        .join('\n')
    },

    async start_session(args) {
      const started = await service.startSession({
        projectKey: String(args.projectKey ?? ''),
        prompt: String(args.prompt ?? ''),
        ...(args.model ? { model: String(args.model) } : {}),
        ...(args.effort ? { effort: args.effort as EffortLevel } : {}),
        ...(args.worktree ? { worktree: true } : {})
      })
      return `Started in ${started.project}. chatId ${started.chatId}. Link: ${chatLink(started.chatId, started.title)}`
    },

    async send_to_session(args) {
      const chatId = String(args.chatId ?? '')
      if (chatId.startsWith(EXTERNAL_PREFIX)) return READ_ONLY
      const how = await service.sendToSession(chatId, String(args.text ?? ''))
      return how === 'queued'
        ? 'Queued. The session is busy and takes the message when its turn ends.'
        : 'Sent.'
    },

    async answer_session(args) {
      const chatId = String(args.chatId ?? '')
      if (chatId.startsWith(EXTERNAL_PREFIX)) return READ_ONLY
      // The master never decides for the user: an answer is only passed on in a turn the user started.
      if (!service.userSpoke()) {
        return 'Refused: only the user can answer a session. Show the question to the user and wait for the reply.'
      }
      const answer: MasterAnswer = {
        ...(args.answers && typeof args.answers === 'object' ? { answers: args.answers } : {}),
        ...(typeof args.approve === 'boolean' ? { approve: args.approve } : {}),
        ...(args.message ? { message: String(args.message) } : {})
      }
      if (answer.answers === undefined && answer.approve === undefined) {
        return 'Error: give `answers` (for a question) or `approve` (for a plan or a permission).'
      }
      return service.answerSession(chatId, answer)
    },

    async session_summary(args) {
      const { text, changedFiles } = await service.sessionSummary(String(args.chatId ?? ''))
      const flat = text.trim()
      const cut = flat.length > SUMMARY_MAX ? `${flat.slice(0, SUMMARY_MAX).trimEnd()}…` : flat
      return `${cut || 'No assistant text yet.'}\n(${changedFiles} changed ${changedFiles === 1 ? 'file' : 'files'})`
    }
  }

  // A tool result is always plain text; a failure becomes a text the model can pass on.
  for (const name of MASTER_TOOL_NAMES) {
    const run = tools[name]
    tools[name] = async (args) => {
      try {
        return await run(args ?? {})
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  }
  return tools
}

export interface MasterProject {
  projectKey: string
  name: string
  basePath: string
}

function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** The project the model meant: by key, by name (any case), by folder name or by path. */
export function resolveProject<P extends MasterProject>(projects: P[], ref: string): P | undefined {
  const want = ref.trim().toLowerCase()
  const norm = (v: string): string => v.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '')
  return (
    projects.find((p) => p.projectKey === ref) ??
    projects.find((p) => p.name.toLowerCase() === want) ??
    projects.find((p) => norm(p.basePath) === norm(want)) ??
    projects.find((p) => folderName(p.basePath).toLowerCase() === want)
  )
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

export function masterSystemPrompt(projects: MasterProject[]): string {
  const list = projects.length
    ? projects.map((p) => `- ${p.name} (key: ${p.projectKey}, path: ${p.basePath})`).join('\n')
    : '(no projects yet)'
  return `# Master chat

You are the master chat of prompt-board, a desktop app that runs Claude Code sessions in the user's projects. You do not write code and you do not read files. You route work to sessions and report on them. Your only tools are ${MASTER_TOOL_NAMES.join(', ')}.

## What you do
- The user gives a task for a project: call start_session with that project's key and the task as the prompt, in the user's words. Give model, effort or worktree only when the user asks for them. Then answer with one line and the link to the new tab.
- The user asks about the sessions ("what is running?", "what is blocked?"): call list_sessions and answer with one line per session: project, title, status.
- The user wants more detail on one session: call session_summary.
- The user has a follow-up for a session: call send_to_session.
- If the project is not clear, ask which one. Do not guess.

## Session events
A message whose lines start with "${SESSION_EVENT_PREFIX}" comes from the app, not from the user. Each line is one session and ends with its id as [chat:<chatId>].
- "needs you": the session waits for the user (a question, a plan to approve, or a permission). Show what it asks, with its options, in one or two short lines and link the tab. Then stop and wait for the user.
- "finished": give the result in at most 3 lines and link the tab.

## Answers
Never answer a question, approve or reject a plan, or allow or deny a permission yourself. Only when the user replies to it in this chat, pass that reply on with answer_session: \`answers\` maps each question text to the chosen option label; \`approve\` is true or false for a plan or a permission; \`message\` carries the user's feedback. If the reply is not clear, ask the user.
Sessions marked read-only run outside prompt-board: you can list and summarize them, nothing more.

## Style
Answer in one or two short lines per session. No headings, no preamble, no chat details: the details are in the session's own tab. Link a session as [title](${CHAT_LINK_PREFIX}<chatId>).

## Projects
${list}`
}

// ---------------------------------------------------------------------------
// SDK wiring
// ---------------------------------------------------------------------------

/** Built-in tools the master must never have (a second lock beside `tools: []`). */
const DISALLOWED_BUILTINS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Agent',
  'Task',
  'Skill'
]

/**
 * Query options that replace the normal chat options for the master chat: no settings (so no
 * CLAUDE.md, hooks, plugins or permission rules), no built-in tools, no Chrome connection, and
 * only the in-process master server.
 */
export function masterQueryOptions(server: unknown, appendPrompt: string): Record<string, unknown> {
  return {
    settingSources: [],
    mcpServers: { [MASTER_SERVER_NAME]: server },
    strictMcpConfig: true,
    tools: [],
    allowedTools: masterAllowedTools(),
    disallowedTools: DISALLOWED_BUILTINS,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: appendPrompt },
    // No `chrome`. The replay flag stays: it ends the queued state of a delivered message.
    extraArgs: { 'replay-user-messages': null }
  }
}

/** The part of the Agent SDK module that builds an in-process MCP server. */
export interface SdkMcpApi {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createSdkMcpServer(options: Record<string, unknown>): any
  tool(
    name: string,
    description: string,
    shape: Record<string, unknown>,
    handler: (args: ToolArgs) => Promise<unknown>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): any
}

/** `z` is zod, loaded by the caller the same way as the SDK (a real dynamic import). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function buildMasterServer(sdk: SdkMcpApi, z: any, tools: MasterTools): unknown {
  const chatId = (): unknown =>
    z.string().describe('The chatId of the session, from list_sessions or an event line')
  const defs: Record<MasterToolName, { description: string; shape: Record<string, unknown> }> = {
    list_sessions: {
      description:
        'List every open session (chats of this app and sessions started elsewhere): project, title, status, age, model and chatId.',
      shape: {}
    },
    start_session: {
      description:
        'Start a new session in a project and send it the prompt. Returns the chatId and a link to the new tab.',
      shape: {
        projectKey: z.string().describe('Key or name of the project, from the project list'),
        prompt: z.string().describe('The task for the session, in the words of the user'),
        model: z
          .string()
          .optional()
          .describe('Model alias (opus, fable, sonnet, haiku). Leave out for the default.'),
        effort: z
          .enum(['low', 'medium', 'high', 'xhigh', 'max'])
          .optional()
          .describe('Leave out for the default.'),
        worktree: z
          .boolean()
          .optional()
          .describe('True to run in a new git worktree on a new branch')
      }
    },
    send_to_session: {
      description:
        'Send a follow-up message to a session of this app. It is queued when the session is busy. Not for answers to a pending question, plan or permission.',
      shape: { chatId: chatId(), text: z.string().describe('The message') }
    },
    answer_session: {
      description:
        'Pass the reply of the user on to a session that waits for a question, a plan or a permission. Only call it with a reply the user gave in this chat.',
      shape: {
        chatId: chatId(),
        answers: z
          .record(z.string(), z.string())
          .optional()
          .describe('For a question: each question text mapped to the chosen option label'),
        approve: z
          .boolean()
          .optional()
          .describe('For a plan or a permission: true = approve / allow, false = reject / deny'),
        message: z
          .string()
          .optional()
          .describe('Feedback of the user when a plan is rejected or a permission is denied')
      }
    },
    session_summary: {
      description:
        'The last assistant text of a session (about 600 characters) and the number of files it changed.',
      shape: { chatId: chatId() }
    }
  }
  return sdk.createSdkMcpServer({
    name: MASTER_SERVER_NAME,
    version: '1.0.0',
    // The master has no tool search, so its tools must be in the prompt from the start.
    alwaysLoad: true,
    tools: MASTER_TOOL_NAMES.map((name) =>
      sdk.tool(name, defs[name].description, defs[name].shape, async (args) => ({
        content: [{ type: 'text', text: await tools[name](args) }]
      }))
    )
  })
}
