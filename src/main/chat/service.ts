import { app, type BrowserWindow } from 'electron'
import { execFileSync } from 'child_process'
import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import os from 'os'
import { basename, join } from 'path'
import { pathToFileURL } from 'url'
import {
  CODEX_DEFAULT_EFFORT,
  CODEX_MODEL,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_TOGGLES,
  EFFORT_LEVELS,
  clampEffort,
  codexTurnEffort,
  staleAnswerText,
  stalePlanText,
  suggestBranchName
} from '../../shared/chat'
import { pathKey, projectPaths, projectRootOf } from '../../shared/pathKey'
import {
  IPC_CHANNELS,
  MASTER_PROJECT_KEY,
  type ClaudeAccountId,
  type ChatAgent,
  type ChatCreateInput,
  type ChatCreateResult,
  type ChatItem,
  type ChatItemsEvent,
  type ChatMeta,
  type ChatMode,
  type ChatPatch,
  type ChatRestartMode,
  type ChatRewindInput,
  type ChatSendInput,
  type PastSession,
  type PermissionDecision,
  type PersistedChat,
  type QueuedMessage,
  type PersistedChatsState,
  type PlanDecision,
  type Project,
  type RateLimits,
  type SessionInfo,
  type SessionsSnapshot,
  type SlashCommandInfo
} from '../../shared/types'
import { accountOfPath, codexAvailable, listAccounts } from '../accounts'
import { startCodexAppServer } from '../codex/appServer'
import { codexRateLimits } from '../codex/rateLimits'
import { createCodexRunner, isCodexThreadId, type CodexRunner } from '../codex/runner'
import { getAcks } from '../sessions/acks'
import { getBoards, mutateKanban } from '../kanban/store'
import { gitInfo, prepareWorkspace } from '../git/git'
import { assertProjectDirectory, listProjects, localProjectPath } from '../projects/store'
import { killPty, spawnPty } from '../pty/manager'
import type { StatusOverlayEntry } from '../sessions/merge'
import { stopSessionProcess } from '../sessions/stopSession'
import { locateTranscript } from '../sessions/transcript'
import {
  buildCurrentSnapshot,
  onSnapshot,
  refreshSnapshotNow,
  setStatusOverlayProvider
} from '../sessions/watcher'
import { readImage } from './attachments'
import { loadClaudeDefaults } from './defaults'
import {
  MASTER_EFFORT,
  MASTER_MODEL,
  MASTER_TITLE,
  buildMasterServer,
  createEventWatcher,
  createMasterTools,
  describePending,
  isMasterChat,
  masterQueryOptions,
  masterSystemPrompt,
  resolveProject,
  type EventWatcher,
  type MasterProject,
  type MasterService
} from './master'
import { createRateLimitTracker } from './rateLimits'
import { createChatRunner, type ChatRunner } from './runner'
import { listProjectSessions } from './sessionIndex'
import { loadChatsState, saveChatsState } from './store'
import {
  createParserState,
  dropItemsFrom,
  getItems,
  getMeta,
  parseLines,
  type ParserState,
  type TranscriptMeta
} from './transcriptParser'

const SDK_MODULE = '@anthropic-ai/claude-agent-sdk'
/** How long a process this app just closed may stay in the registry before it counts as foreign. */
const RELEASE_GRACE_MS = 8000
const BROADCAST_MS = 50
const TITLE_MAX = 60
const PLACEHOLDER_TITLES = new Set(['New chat', 'Chat'])
const COMMANDS_TTL_MS = 10 * 60 * 1000
const RATE_FIRST_PROBE_MS = 5000
const RATE_PROBE_EVERY_MS = 10 * 60 * 1000

interface Live {
  mode: ChatMode
  ptyId?: string
  contextTokens?: number
  contextWindow?: number
  queued?: QueuedMessage[]
}

interface Tail {
  path: string
  offset: number
  busy: boolean
}

interface Ctx {
  getWindow: () => BrowserWindow | null
  state: PersistedChatsState
  runner: ChatRunner
  overlay: Map<string, StatusOverlayEntry>
  live: Map<string, Live>
  parsers: Map<string, ParserState>
  tails: Map<string, Tail>
  histories: Map<string, Promise<void>>
  firstSends: Set<string>
  /** sessionId -> when this app last closed its process (it may linger in the registry). */
  released: Map<string, number>
  snapshot: SessionsSnapshot | null
  unsubscribe: () => void
  broadcastTimer: ReturnType<typeof setTimeout> | null
  saveChain: Promise<void>
  ready: Promise<void>
  rate: ReturnType<typeof createRateLimitTracker>
  rateSecond: ReturnType<typeof createRateLimitTracker>
  rateTimers: ReturnType<typeof setTimeout>[]
  codex: CodexRunner
  codexRate: RateLimits | null
  /** sessionId -> acknowledged statusUpdatedAt (the acks store's cache; Codex chats read it). */
  acks: Record<string, number>
  commandsCache: Map<string, { at: number; list: SlashCommandInfo[] }>
  /** The chat on screen in the renderer (null = a board or nothing). */
  viewing: string | null
  /** The master works on a message the user typed; false for a turn that a session event started. */
  masterUserTurn: boolean
  watcher: EventWatcher
}

let ctx: Ctx | null = null

function need(): Ctx {
  if (!ctx) throw new Error('Chat service is not initialised')
  return ctx
}

// ---------------------------------------------------------------------------
// Default runner dependencies
// ---------------------------------------------------------------------------

let cachedClaudePath: string | undefined

function claudePath(): string {
  if (cachedClaudePath) return cachedClaudePath
  const fallback = join(
    os.homedir(),
    '.local',
    'bin',
    process.platform === 'win32' ? 'claude.exe' : 'claude'
  )
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], {
      encoding: 'utf-8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    cachedClaudePath =
      (process.platform === 'win32' ? lines.find((l) => /\.exe$/i.test(l)) : undefined) ??
      lines[0] ??
      fallback
  } catch {
    cachedClaudePath = fallback
  }
  return cachedClaudePath
}

/** The SDK module is loaded untyped (ESM-only, real dynamic import); the runner narrows its use. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SdkModule = any

async function loadEsm(name: string, entry: string[]): Promise<SdkModule> {
  // The SDK is ESM-only; a plain import() would be rewritten to require() in the CJS main bundle.
  const dynamicImport = new Function('s', 'return import(s)') as (s: string) => Promise<SdkModule>
  try {
    return await dynamicImport(name)
  } catch (err) {
    try {
      return await dynamicImport(
        pathToFileURL(join(app.getAppPath(), 'node_modules', ...entry)).href
      )
    } catch {
      throw err
    }
  }
}

function loadSdk(): Promise<SdkModule> {
  return loadEsm(SDK_MODULE, ['@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'])
}

// ---------------------------------------------------------------------------
// Meta assembly
// ---------------------------------------------------------------------------

function parserFor(chatId: string): ParserState {
  const c = need()
  let p = c.parsers.get(chatId)
  if (!p) {
    const cwd = c.state.chats.find((x) => x.chatId === chatId)?.cwd
    p = createParserState(cwd)
    c.parsers.set(chatId, p)
  }
  return p
}

function sessionIndex(): Map<string, { session: SessionInfo; projectKey: string }> {
  const index = new Map<string, { session: SessionInfo; projectKey: string }>()
  for (const project of need().snapshot?.projects ?? []) {
    for (const session of project.sessions) {
      index.set(session.sessionId, { session, projectKey: project.projectKey })
    }
  }
  return index
}

function ownMeta(
  chat: PersistedChat,
  index: Map<string, { session: SessionInfo; projectKey: string }>
): ChatMeta {
  const c = need()
  const agent: ChatAgent = chat.agent ?? 'claude'
  const live = c.live.get(chat.chatId)
  const session = index.get(chat.sessionId)?.session
  const o = c.overlay.get(chat.sessionId)
  const parserMeta = c.parsers.has(chat.chatId) ? getMeta(parserFor(chat.chatId)) : undefined

  // Live in the registry but not driven by this app: another process owns the session.
  const elsewhere =
    session !== undefined &&
    !c.runner.isRunning(chat.chatId) &&
    live?.mode !== 'tui' &&
    Date.now() - (c.released.get(chat.sessionId) ?? 0) > RELEASE_GRACE_MS
  let status: ChatMeta['status'] = 'idle'
  let waitingFor: string | undefined
  let statusUpdatedAt: number | undefined
  let acknowledged: boolean | undefined = true
  if (o) {
    status = o.status
    waitingFor = o.waitingFor
    statusUpdatedAt = o.statusUpdatedAt
    acknowledged =
      agent === 'codex'
        ? c.acks[chat.sessionId] === o.statusUpdatedAt
        : session?.statusUpdatedAt === o.statusUpdatedAt
          ? session.acknowledged
          : false
  } else if (session) {
    status = session.status
    waitingFor = session.waitingFor
    statusUpdatedAt = session.statusUpdatedAt
    acknowledged = session.acknowledged
  }

  const title =
    PLACEHOLDER_TITLES.has(chat.title) && (session?.aiTitle ?? parserMeta?.aiTitle)
      ? ((session?.aiTitle ?? parserMeta?.aiTitle) as string)
      : chat.title

  return {
    ...chat,
    ...(chat.branch || !parserMeta?.gitBranch ? {} : { branch: parserMeta.gitBranch }),
    title,
    account: chat.account ?? 1,
    agent,
    status,
    ...(waitingFor !== undefined ? { waitingFor } : {}),
    ...(acknowledged !== undefined ? { acknowledged } : {}),
    ...(statusUpdatedAt !== undefined ? { statusUpdatedAt } : {}),
    mode: live?.mode === 'tui' ? 'tui' : elsewhere ? 'external' : 'sdk',
    contextTokens: live?.contextTokens ?? parserMeta?.contextTokens,
    contextWindow: live?.contextWindow,
    totalTokens: session?.totalTokens ?? parserMeta?.totalTokens,
    ...(live?.queued?.length ? { queued: live.queued } : {})
  }
}

function externalMeta(session: SessionInfo, projectKey: string): ChatMeta {
  const chatId = 'ext:' + session.sessionId
  const parserMeta = need().parsers.has(chatId) ? getMeta(parserFor(chatId)) : undefined
  return {
    chatId,
    projectKey,
    sessionId: session.sessionId,
    title: session.name || session.aiTitle || basename(session.cwd) || 'Session',
    cwd: session.cwd,
    ...(parserMeta?.gitBranch ? { branch: parserMeta.gitBranch } : {}),
    model: session.model ?? parserMeta?.model ?? '',
    effort: parserMeta?.effort ?? 'high',
    toggles: DEFAULT_TOGGLES,
    permissionMode: DEFAULT_PERMISSION_MODE,
    account: session.account ?? 1,
    agent: 'claude',
    contextTokens: parserMeta?.contextTokens,
    totalTokens: session.totalTokens ?? parserMeta?.totalTokens,
    status: session.status,
    ...(session.waitingFor !== undefined ? { waitingFor: session.waitingFor } : {}),
    ...(session.acknowledged !== undefined ? { acknowledged: session.acknowledged } : {}),
    statusUpdatedAt: session.statusUpdatedAt,
    mode: 'external',
    started: true,
    createdAt: session.startedAt,
    updatedAt: session.updatedAt
  }
}

function buildMetas(): ChatMeta[] {
  const c = need()
  const index = sessionIndex()
  const own = c.state.chats.map((chat) => ownMeta(chat, index))
  const ownSessions = new Set(c.state.chats.map((chat) => chat.sessionId))
  const externals: ChatMeta[] = []
  for (const { session, projectKey } of index.values()) {
    if (!ownSessions.has(session.sessionId)) externals.push(externalMeta(session, projectKey))
  }
  return [...own, ...externals]
}

function findOwn(chatId: string): PersistedChat | undefined {
  return need().state.chats.find((chat) => chat.chatId === chatId)
}

function metaFor(chatId: string): ChatMeta | undefined {
  return buildMetas().find((m) => m.chatId === chatId)
}

// ---------------------------------------------------------------------------
// Broadcast + persistence
// ---------------------------------------------------------------------------

function scheduleBroadcast(): void {
  const c = need()
  if (c.broadcastTimer) return
  c.broadcastTimer = setTimeout(() => {
    c.broadcastTimer = null
    const win = c.getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.chat.changed, buildMetas())
  }, BROADCAST_MS)
}

function sendItems(event: ChatItemsEvent): void {
  const win = need().getWindow()
  if (win && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.chat.items, event)
}

function persist(): Promise<void> {
  const c = need()
  const snapshot: PersistedChatsState = {
    chats: c.state.chats.map((chat) => ({ ...chat })),
    activeByProject: { ...c.state.activeByProject }
  }
  c.saveChain = c.saveChain
    .catch(() => {})
    .then(() => saveChatsState(snapshot))
    .catch((err) => console.error('saveChatsState failed', err))
  return c.saveChain
}

function changed(): void {
  void persist()
  scheduleBroadcast()
}

// ---------------------------------------------------------------------------
// Transcript history + live tail
// ---------------------------------------------------------------------------

async function readNewLines(tail: Tail): Promise<string[]> {
  let size: number
  try {
    size = (await fs.stat(tail.path)).size
  } catch {
    return []
  }
  if (size < tail.offset) tail.offset = 0
  if (size === tail.offset) return []
  const handle = await fs.open(tail.path, 'r')
  try {
    const buffer = Buffer.alloc(size - tail.offset)
    await handle.read(buffer, 0, buffer.length, tail.offset)
    const end = buffer.lastIndexOf(0x0a)
    if (end < 0) return []
    tail.offset += end + 1
    return buffer
      .subarray(0, end + 1)
      .toString('utf-8')
      .split('\n')
  } finally {
    await handle.close()
  }
}

function chatIdentity(
  chatId: string
): { sessionId: string; cwd?: string; account: ClaudeAccountId } | undefined {
  const own = findOwn(chatId)
  if (own) return { sessionId: own.sessionId, cwd: own.cwd, account: own.account ?? 1 }
  if (chatId.startsWith('ext:')) {
    const sessionId = chatId.slice(4)
    const session = sessionIndex().get(sessionId)?.session
    return { sessionId, cwd: session?.cwd, account: session?.account ?? 1 }
  }
  return undefined
}

function ensureHistory(chatId: string): Promise<void> {
  const c = need()
  let pending = c.histories.get(chatId)
  if (!pending) {
    pending = (async () => {
      const identity = chatIdentity(chatId)
      if (!identity) return
      const path = await locateTranscript(identity.sessionId)
      if (!path) return
      const tail: Tail = { path, offset: 0, busy: false }
      c.tails.set(chatId, tail)
      const state = c.parsers.get(chatId) ?? createParserState(identity.cwd)
      c.parsers.set(chatId, state)
      if (state.items.size > 0) {
        tail.offset = (await fs.stat(path)).size
        return
      }
      parseLines(state, await readNewLines(tail))
      // The parsed meta (context tokens, model, effort, branch) feeds the chat list.
      scheduleBroadcast()
    })().catch((err) => {
      c.histories.delete(chatId)
      console.error('chat history failed', err)
    })
    c.histories.set(chatId, pending)
  }
  return pending
}

async function tailChat(chatId: string): Promise<void> {
  const c = need()
  const tail = c.tails.get(chatId)
  if (!tail || tail.busy) return
  tail.busy = true
  try {
    const items = parseLines(parserFor(chatId), await readNewLines(tail))
    if (items.length) sendItems({ chatId, upsert: items })
  } catch (err) {
    console.error('chat tail failed', err)
  } finally {
    tail.busy = false
  }
}

function onNewSnapshot(snapshot: SessionsSnapshot): void {
  const c = need()
  c.snapshot = snapshot
  scheduleBroadcast()
  for (const chatId of c.tails.keys()) {
    const isExternal = chatId.startsWith('ext:')
    if (isExternal || c.live.get(chatId)?.mode === 'tui') void tailChat(chatId)
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export function initChatService(getWindow: () => BrowserWindow | null): void {
  if (ctx) return
  const overlay = new Map<string, StatusOverlayEntry>()
  const c: Ctx = {
    getWindow,
    state: { chats: [], activeByProject: {} },
    runner: undefined as unknown as ChatRunner,
    overlay,
    live: new Map(),
    parsers: new Map(),
    tails: new Map(),
    histories: new Map(),
    firstSends: new Set(),
    released: new Map(),
    snapshot: null,
    unsubscribe: () => {},
    broadcastTimer: null,
    saveChain: Promise.resolve(),
    ready: Promise.resolve(),
    rate: createRateLimitTracker(Date.now),
    rateSecond: createRateLimitTracker(Date.now),
    rateTimers: [],
    codex: undefined as unknown as CodexRunner,
    codexRate: null,
    acks: {},
    commandsCache: new Map(),
    viewing: null,
    masterUserTurn: false,
    watcher: createEventWatcher({
      isActiveTab: (chatId) => c.viewing === chatId && (getWindow()?.isFocused() ?? false),
      push: pushMasterEvent,
      summary: async (chatId) => (await summaryOf(chatId)).text,
      now: Date.now,
      setTimer: (fn, ms) => {
        const timer = setTimeout(() => {
          void Promise.resolve()
            .then(fn)
            .catch((err) => console.error('master event failed', err))
        }, ms)
        timer.unref?.()
      }
    })
  }
  ctx = c

  c.runner = createChatRunner({
    loadSdk,
    claudePath,
    readImage,
    parserFor,
    emitItems: sendItems,
    optionsFor: masterOptionsFor,
    onConversationCleared(chatId) {
      void restart(chatId, 'fresh').catch((err) => console.error('reset after /clear failed', err))
    },
    onRateLimit(info, account) {
      if (trackerOf(c, account).applyEvent(info)) broadcastRate()
    },
    emitStatus(chatId, status, waitingFor) {
      const chat = findOwn(chatId)
      if (!chat) return
      const before = overlay.get(chat.sessionId)?.status ?? 'idle'
      if (status === 'idle') {
        overlay.delete(chat.sessionId)
        chat.updatedAt = Date.now()
        void persist()
        void refreshRate(chatId)
      } else {
        const prev = overlay.get(chat.sessionId)
        if (!prev || prev.status !== status || prev.waitingFor !== waitingFor) {
          overlay.set(chat.sessionId, {
            status,
            ...(waitingFor !== undefined ? { waitingFor } : {}),
            statusUpdatedAt: Date.now()
          })
        }
      }
      void refreshSnapshotNow(getWindow)
      scheduleBroadcast()
      reportToMaster(chat, before, status, waitingFor)
    },
    emitMeta(chatId, patch) {
      const live = c.live.get(chatId) ?? { mode: 'sdk' as ChatMode }
      if (patch.contextTokens !== undefined) live.contextTokens = patch.contextTokens
      if (patch.contextWindow !== undefined) live.contextWindow = patch.contextWindow
      if (patch.queued !== undefined) live.queued = patch.queued
      c.live.set(chatId, live)
      const own = findOwn(chatId)
      if (patch.permissionMode && own && own.permissionMode !== patch.permissionMode) {
        own.permissionMode = patch.permissionMode
        void persist()
      }
      scheduleBroadcast()
    }
  })

  c.codex = createCodexRunner({
    client: startCodexAppServer,
    sendReply: sendStale,
    emitItems: sendItems,
    emitStatus: (chatId, status) => codexStatus(chatId, status),
    emitMeta(chatId, patch) {
      const live = c.live.get(chatId) ?? { mode: 'sdk' as ChatMode }
      if (patch.contextTokens !== undefined) live.contextTokens = patch.contextTokens
      if (patch.contextWindow !== undefined) live.contextWindow = patch.contextWindow
      c.live.set(chatId, live)
      scheduleBroadcast()
    },
    onThreadStarted(chatId, threadId) {
      const chat = findOwn(chatId)
      if (!chat) return
      chat.sessionId = threadId
      void persist()
      scheduleBroadcast()
    },
    onRateLimits: (params) => applyCodexRate(params)
  })

  setStatusOverlayProvider(() => overlay)
  c.unsubscribe = onSnapshot(onNewSnapshot)

  c.ready = (async () => {
    c.acks = await getAcks().catch(() => ({}))
    c.state = await loadChatsState()
    await ensureMasterChat(c)
    c.snapshot = (await buildCurrentSnapshot().catch(() => null)) ?? c.snapshot
    scheduleBroadcast()
  })().catch((err) => console.error('chat service init failed', err))

  const probe = (): void => void probeRate()
  const first = setTimeout(() => {
    probe()
    // Warm the past-session index (reads every transcript head/tail once) so the resume picker
    // opens instantly; later calls only re-read files whose mtime/size changed.
    void listProjectSessions('__warmup__').catch(() => undefined)
    const every = setInterval(probe, RATE_PROBE_EVERY_MS)
    every.unref?.()
    c.rateTimers.push(every)
  }, RATE_FIRST_PROBE_MS)
  c.rateTimers.push(first)
  for (const t of c.rateTimers) t.unref?.()
}

// ---------------------------------------------------------------------------
// Codex (one `codex app-server` per Codex chat, see ../codex/runner.ts)
// ---------------------------------------------------------------------------

function isCodex(chat: { agent?: ChatAgent } | undefined): boolean {
  return chat?.agent === 'codex'
}

/** Codex threads are not in the Claude registry: the overlay alone carries their status. */
function codexStatus(chatId: string, status: ChatMeta['status']): void {
  const c = need()
  const chat = findOwn(chatId)
  if (!chat) return
  const before = c.overlay.get(chat.sessionId)?.status ?? 'idle'
  if (before === status) return
  // A finished turn stays as an `idle` entry, so the tab shows "Needs you" until it is seen.
  c.overlay.set(chat.sessionId, { status, statusUpdatedAt: Date.now() })
  if (status === 'idle') {
    chat.updatedAt = Date.now()
    void persist()
    void probeCodexRate()
  }
  scheduleBroadcast()
  reportToMaster(chat, before, status)
}

function trackerOf(c: Ctx, account: ClaudeAccountId): Ctx['rate'] {
  return account === 2 ? c.rateSecond : c.rate
}

function rateView(c: Ctx): RateLimits {
  const second = c.rateSecond.get()
  const view = second.available ? { ...c.rate.get(), second } : c.rate.get()
  return c.codexRate?.available ? { ...view, codex: c.codexRate } : view
}

function applyCodexRate(resp: unknown): void {
  const c = ctx
  if (!c || resp === null) return
  const next = codexRateLimits(resp, Date.now())
  const prev = c.codexRate
  c.codexRate = next
  if (JSON.stringify(prev?.windows) !== JSON.stringify(next.windows) || !prev) broadcastRate()
}

async function probeCodexRate(): Promise<void> {
  const c = ctx
  if (!c || !codexAvailable()) return
  applyCodexRate(await c.codex.readRateLimits())
}

function broadcastRate(): void {
  const c = need()
  const win = c.getWindow()
  if (win && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.rate.changed, rateView(c))
}

async function refreshRate(chatId: string): Promise<void> {
  const c = ctx
  if (!c || isCodex(findOwn(chatId))) return
  const resp = await c.runner.usage(chatId)
  const account = findOwn(chatId)?.account ?? 1
  if (resp !== null && trackerOf(c, account).applyUsage(resp)) broadcastRate()
}

async function probeRate(): Promise<void> {
  const c = ctx
  if (!c) return
  await c.ready
  const first = (await listProjects().catch(() => []))[0]
  const cwd = first ? localProjectPath(first) : os.homedir()
  for (const { id, available } of listAccounts()) {
    if (!available) continue
    const resp = await c.runner.probeUsage(cwd, id)
    if (ctx === c && resp !== null && trackerOf(c, id).applyUsage(resp)) broadcastRate()
  }
  await probeCodexRate()
}

async function getRateLimits(): Promise<RateLimits> {
  return rateView(need())
}

async function ready(): Promise<Ctx> {
  const c = need()
  await c.ready
  return c
}

async function list(): Promise<{ chats: ChatMeta[]; activeByProject: Record<string, string> }> {
  const c = await ready()
  return { chats: buildMetas(), activeByProject: { ...c.state.activeByProject } }
}

/** Last cwd, model, effort and branch recorded in a session's transcript. */
async function transcriptMetaOf(sessionId: string): Promise<TranscriptMeta | undefined> {
  const path = await locateTranscript(sessionId)
  if (!path) return undefined
  const text = await fs.readFile(path, 'utf8').catch(() => '')
  const state = createParserState()
  parseLines(state, text.split(/\r?\n/))
  return getMeta(state)
}

async function create(input: ChatCreateInput): Promise<ChatCreateResult> {
  const c = await ready()
  if (input.resumeSessionId) {
    const existing = c.state.chats.find((chat) => chat.sessionId === input.resumeSessionId)
    if (existing) {
      c.state.activeByProject[existing.projectKey] = existing.chatId
      changed()
      return { chat: metaFor(existing.chatId) as ChatMeta, draftText: input.draftText }
    }
  }

  const project = (await listProjects()).find((p) => p.projectKey === input.projectKey)
  // A resumed session may belong to an auto-discovered folder with no saved project.
  if (!project?.basePath && !input.resumeSessionId) {
    throw new Error(`Unknown project: ${input.projectKey}`)
  }

  let cwd = project ? localProjectPath(project) : ''
  let resumed: TranscriptMeta | undefined
  let account: ClaudeAccountId = input.account ?? 1
  // A card link to a Codex thread (UUIDv7) reopens it as a Codex chat.
  const agent: ChatAgent =
    input.agent ??
    (input.resumeSessionId && isCodexThreadId(input.resumeSessionId) ? 'codex' : 'claude')
  if (input.resumeSessionId && agent === 'codex') {
    const linked = (await getBoards()).cards.find(
      (card) => card.link?.sessionId === input.resumeSessionId
    )?.link?.cwd
    cwd = linked ?? cwd
  } else if (input.resumeSessionId) {
    resumed = await transcriptMetaOf(input.resumeSessionId)
    const liveSession = sessionIndex().get(input.resumeSessionId)?.session
    const live = liveSession?.cwd
    const transcript = await locateTranscript(input.resumeSessionId)
    account = liveSession?.account ?? (transcript ? accountOfPath(transcript) : account)
    const linked = (await getBoards()).cards.find(
      (card) => card.link?.sessionId === input.resumeSessionId
    )?.link?.cwd
    cwd = live ?? resumed?.cwd ?? linked ?? cwd
  }
  if (!cwd) throw new Error(`Unknown project: ${input.projectKey}`)
  const root = project ? projectRootOf(project, cwd) : undefined
  const worktreeMark = `${root ? pathKey(root) : input.projectKey}/.claude/worktrees/`
  const worktreeSlugOfCwd = pathKey(cwd).startsWith(worktreeMark)
    ? pathKey(cwd).slice(worktreeMark.length).split('/')[0]
    : undefined

  const defaults = await loadClaudeDefaults(account)
  const now = Date.now()
  const chat: PersistedChat = {
    chatId: randomUUID(),
    projectKey: input.projectKey,
    sessionId: input.resumeSessionId ?? randomUUID(),
    title: input.title ?? 'New chat',
    cwd,
    ...(resumed?.gitBranch ? { branch: resumed.gitBranch } : {}),
    ...(worktreeSlugOfCwd ? { worktreePath: `.claude/worktrees/${worktreeSlugOfCwd}` } : {}),
    model: agent === 'codex' ? CODEX_MODEL : (resumed?.model ?? defaults.model),
    effort: agent === 'codex' ? CODEX_DEFAULT_EFFORT : (resumed?.effort ?? defaults.effort),
    toggles: DEFAULT_TOGGLES,
    permissionMode: defaults.permissionMode,
    ...(account === 2 ? { account } : {}),
    ...(agent === 'codex' ? { agent } : {}),
    started: Boolean(input.resumeSessionId),
    ...(input.cardId ? { cardId: input.cardId } : {}),
    createdAt: now,
    updatedAt: now
  }

  let at = -1
  c.state.chats.forEach((other, i) => {
    if (other.projectKey === input.projectKey) at = i
  })
  if (at < 0) c.state.chats.push(chat)
  else c.state.chats.splice(at + 1, 0, chat)
  c.state.activeByProject[input.projectKey] = chat.chatId
  changed()
  return { chat: metaFor(chat.chatId) as ChatMeta, draftText: input.draftText }
}

async function update(chatId: string, patch: ChatPatch): Promise<ChatMeta> {
  const c = await ready()
  const chat = findOwn(chatId)
  if (!chat) throw new Error(`Unknown chat: ${chatId}`)
  const before = {
    model: chat.model,
    effort: chat.effort,
    fanOut: chat.toggles.fanOut,
    permissionMode: chat.permissionMode
  }
  if (patch.model !== undefined) chat.model = patch.model
  if (patch.effort !== undefined) chat.effort = patch.effort
  if (patch.toggles !== undefined) chat.toggles = patch.toggles
  if (patch.title !== undefined) chat.title = patch.title
  if (patch.permissionMode !== undefined) chat.permissionMode = patch.permissionMode
  if (patch.account !== undefined && !chat.started) chat.account = patch.account
  if (patch.agent !== undefined && !chat.started && patch.agent !== (chat.agent ?? 'claude')) {
    if (patch.agent === 'codex') {
      chat.agent = 'codex'
      chat.model = CODEX_MODEL
    } else {
      delete chat.agent
      chat.model = (await loadClaudeDefaults(chat.account ?? 1)).model
    }
  }
  chat.effort = clampEffort(chat.effort, chat.agent ?? 'claude')
  // Codex chats have one model and no Claude permission modes.
  if (isCodex(chat)) {
    chat.model = CODEX_MODEL
    chat.permissionMode = before.permissionMode
  }
  chat.updatedAt = Date.now()

  if (!isCodex(chat) && c.runner.isRunning(chatId)) {
    if (chat.model !== before.model) await c.runner.setModel(chatId, chat.model)
    if (chat.permissionMode !== before.permissionMode) {
      await c.runner.setPermissionMode(chatId, chat.permissionMode)
    }
    if (chat.effort !== before.effort || chat.toggles.fanOut !== before.fanOut) {
      await c.runner.setEffort(chatId, chat.effort, chat.toggles.fanOut)
    }
  }
  changed()
  return metaFor(chatId) as ChatMeta
}

async function send(input: ChatSendInput, opts?: { event?: boolean }): Promise<void> {
  const c = await ready()
  const chat = findOwn(input.chatId)
  if (!chat) throw new Error('This session is read-only here')
  // Fail closed: a session event also ends the user's turn, so no answer goes out unseen.
  if (isMasterChat(chat)) c.masterUserTurn = !opts?.event
  if (c.live.get(chat.chatId)?.mode === 'tui') throw new Error('This chat is open in the terminal')
  assertNotElsewhere(chat.chatId)

  const wasStarted = chat.started
  if (!wasStarted) {
    if (c.firstSends.has(chat.chatId)) return
    c.firstSends.add(chat.chatId)
  }
  try {
    // A missing folder makes the SDK's spawn fail with ENOENT, which it reports as a bogus
    // "binary failed to launch (libc)" error. Fail early with the real reason.
    await assertProjectDirectory(chat.cwd)
    if (!wasStarted) {
      const project = (await listProjects()).find((p) => p.projectKey === chat.projectKey)
      const base = project ? localProjectPath(project) : chat.cwd
      const plan = input.workspace
      if (plan && (plan.newWorktree || plan.newBranch)) {
        const ws = await prepareWorkspace(base, plan)
        chat.cwd = ws.cwd
        chat.branch = ws.branch
        if (ws.worktreePath) chat.worktreePath = ws.worktreePath
      } else {
        chat.branch = (await gitInfo(chat.cwd)).branch
      }
      if (PLACEHOLDER_TITLES.has(chat.title) && !chat.cardId) {
        const first = input.text
          .split(/\r?\n/)
          .find((l) => l.trim())
          ?.trim()
        if (first) chat.title = first.slice(0, TITLE_MAX)
      }
      c.parsers.delete(chat.chatId)
    }
    if (!opts?.event) chat.toggles = input.toggles
    chat.updatedAt = Date.now()

    if (isCodex(chat)) {
      try {
        await c.codex.send(
          { ...(metaFor(chat.chatId) as ChatMeta), started: wasStarted },
          { text: input.text, attachments: input.attachments },
          { interrupt: input.interrupt }
        )
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        sendItems({
          chatId: chat.chatId,
          upsert: [
            { kind: 'system', id: `err-${randomUUID()}`, tone: 'error', text: `Codex: ${message}` }
          ]
        })
        throw err
      }
    } else {
      await c.runner.send(
        { ...(metaFor(chat.chatId) as ChatMeta), started: wasStarted },
        { text: input.text, attachments: input.attachments, toggles: input.toggles },
        { interrupt: input.interrupt }
      )
    }
    chat.started = true
    changed()

    if (!wasStarted && chat.cardId) {
      try {
        await mutateKanban({
          type: 'updateCard',
          id: chat.cardId,
          patch: { link: { sessionId: chat.sessionId, cwd: chat.cwd } }
        })
      } catch (err) {
        console.error('linking card failed', err)
      }
    }
  } finally {
    c.firstSends.delete(chat.chatId)
  }
}

async function interrupt(chatId: string): Promise<void> {
  const c = need()
  if (isCodex(findOwn(chatId))) await c.codex.interrupt(chatId)
  else await c.runner.interrupt(chatId)
}

function cancelQueued(chatId: string, messageId: string): Promise<boolean> {
  return need().runner.cancelQueued(chatId, messageId)
}

async function answer(
  chatId: string,
  toolUseId: string,
  answers: Record<string, string> | null
): Promise<void> {
  if (isCodex(findOwn(chatId))) {
    await need().codex.answerQuestion(chatId, toolUseId, answers)
    return
  }
  if (need().runner.answerQuestion(chatId, toolUseId, answers)) return
  // The live question is gone (the app was relaunched, the chat's Claude closed after idling, or
  // the CLI cancelled the dialog). Settle the card and send the answer as a normal message.
  settleCard(chatId, toolUseId, (item) =>
    item.kind === 'question'
      ? { ...item, ...(answers ? { state: 'answered', answers } : { state: 'skipped' }) }
      : null
  )
  if (answers) await sendStale(chatId, staleAnswerText(answers))
}

async function decidePlan(
  chatId: string,
  toolUseId: string,
  decision: PlanDecision
): Promise<void> {
  if (need().runner.decidePlan(chatId, toolUseId, decision)) return
  settleCard(chatId, toolUseId, (item) =>
    item.kind === 'plan' ? { ...item, state: decision.approve ? 'approved' : 'rejected' } : null
  )
  if (decision.approve) await update(chatId, { permissionMode: 'bypassPermissions' })
  await sendStale(chatId, stalePlanText(decision))
}

/** Updates a pending question/plan card whose live prompt is gone, so it stops looking open. */
function settleCard(
  chatId: string,
  toolUseId: string,
  settle: (item: ChatItem) => ChatItem | null
): void {
  const state = parserFor(chatId)
  const item = state.items.get(toolUseId)
  const next = item && settle(item)
  if (!next) return
  state.items.set(toolUseId, next)
  sendItems({ chatId, upsert: [next] })
}

async function sendStale(chatId: string, text: string): Promise<void> {
  const chat = findOwn(chatId)
  if (!chat) return
  await send({ chatId, text, attachments: [], toggles: chat.toggles })
}

async function decidePermission(
  chatId: string,
  toolUseId: string,
  decision: PermissionDecision
): Promise<void> {
  need().runner.decidePermission(chatId, toolUseId, decision)
}

async function restart(chatId: string, mode: ChatRestartMode): Promise<ChatMeta> {
  const c = await ready()
  const chat = findOwn(chatId)
  if (!chat) throw new Error(`Unknown chat: ${chatId}`)
  c.released.set(chat.sessionId, Date.now())
  c.runner.close(chatId)
  c.codex.close(chatId)
  c.overlay.delete(chat.sessionId)
  if (mode === 'fresh') {
    chat.sessionId = randomUUID()
    chat.started = false
    chat.title = isMasterChat(chat) ? MASTER_TITLE : 'New chat'
    chat.updatedAt = Date.now()
    c.parsers.delete(chatId)
    c.tails.delete(chatId)
    c.histories.delete(chatId)
    c.firstSends.delete(chatId)
    sendItems({ chatId, reset: [] })
    changed()
  } else {
    scheduleBroadcast()
  }
  void refreshSnapshotNow(c.getWindow)
  return metaFor(chatId) as ChatMeta
}

/**
 * `parentUuid` of the transcript record with `uuid` (null = first message), or undefined when the
 * transcript or the record is missing.
 */
async function transcriptParentOf(
  sessionId: string,
  uuid: string
): Promise<string | null | undefined> {
  const path = await locateTranscript(sessionId)
  if (!path) return undefined
  const text = await fs.readFile(path, 'utf8').catch(() => '')
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(uuid)) continue
    try {
      const rec = JSON.parse(line) as { uuid?: string; parentUuid?: string | null }
      if (rec.uuid === uuid) return rec.parentUuid ?? null
    } catch {
      // partial line
    }
  }
  return undefined
}

async function rewind(input: ChatRewindInput): Promise<void> {
  const c = await ready()
  const chat = findOwn(input.chatId)
  if (!chat) throw new Error('This session is read-only here')
  if (isCodex(chat)) throw new Error('Editing a sent message is not available in Codex chats')
  assertNotElsewhere(input.chatId)
  c.released.set(chat.sessionId, Date.now())
  await ensureHistory(input.chatId)
  const parser = parserFor(input.chatId)
  const edited = getItems(parser).find((i) => i.id === input.userItemId)
  if (edited?.kind !== 'user') throw new Error('Message not found')
  const send_ = (): Promise<void> =>
    send({
      chatId: input.chatId,
      text: input.text,
      attachments: input.attachments,
      toggles: input.toggles
    })

  // The transcript's own parent link wins; the live item's chain tip is the fallback.
  const recorded = await transcriptParentOf(chat.sessionId, edited.id)
  const forkFrom = recorded !== undefined ? recorded : edited.parentUuid
  if (forkFrom == null) {
    await restart(input.chatId, 'fresh')
    return send_()
  }
  const res = await c.runner.rewind(metaFor(input.chatId) as ChatMeta, {
    forkFrom,
    userUuid: edited.id,
    revertFiles: input.revertFiles
  })
  dropItemsFrom(parser, edited.id)
  sendItems({ chatId: input.chatId, reset: getItems(parser) })
  if (res.error) {
    sendItems({
      chatId: input.chatId,
      upsert: [
        {
          kind: 'system',
          id: `err-${randomUUID()}`,
          tone: 'error',
          text: `Could not restore files: ${res.error}`
        }
      ]
    })
  }
  return send_()
}

async function listSessions(
  projectKey: string,
  opts?: { offset?: number }
): Promise<PastSession[]> {
  const c = await ready()
  const project = (await listProjects()).find((p) => p.projectKey === projectKey)
  const keys = project ? projectPaths(project).map(pathKey) : [projectKey]
  const past = await listProjectSessions(keys, opts)
  const open = new Map(c.state.chats.map((chat) => [chat.sessionId, chat.chatId]))
  return past.map((s) => {
    const openChatId = open.get(s.sessionId)
    return openChatId ? { ...s, openChatId } : s
  })
}

async function listCommands(chatId: string): Promise<SlashCommandInfo[]> {
  const c = await ready()
  const identity = chatIdentity(chatId)
  const cwd = identity?.cwd
  if (!identity || !cwd || isCodex(findOwn(chatId))) return []
  const key = `${identity.account}:${cwd}`
  const hit = c.commandsCache.get(key)
  if (hit && Date.now() - hit.at < COMMANDS_TTL_MS) return hit.list
  const running = await c.runner.commands(chatId)
  const list = running?.length ? running : await c.runner.probeCommands(cwd, identity.account)
  if (list.length) c.commandsCache.set(key, { at: Date.now(), list })
  return list
}

async function close(chatId: string): Promise<void> {
  const c = await ready()
  const chat = findOwn(chatId)
  // The master chat is pinned: it cannot be closed.
  if (!chat || isMasterChat(chat)) return
  c.runner.close(chatId)
  c.codex.close(chatId)
  const ptyId = c.live.get(chatId)?.ptyId
  if (ptyId) killPty(ptyId)
  c.overlay.delete(chat.sessionId)
  c.state.chats = c.state.chats.filter((x) => x.chatId !== chatId)
  for (const [projectKey, tab] of Object.entries(c.state.activeByProject)) {
    if (tab === chatId) c.state.activeByProject[projectKey] = 'board'
  }
  c.live.delete(chatId)
  c.parsers.delete(chatId)
  c.tails.delete(chatId)
  c.histories.delete(chatId)
  changed()
  void refreshSnapshotNow(c.getWindow)
}

async function history(chatId: string): Promise<ChatItem[]> {
  const c = await ready()
  const own = findOwn(chatId)
  if (isCodex(own)) {
    return c.codex.history(metaFor(chatId) as ChatMeta).catch((err) => {
      console.error('codex history failed', err)
      return [
        {
          kind: 'system' as const,
          id: 'codex-history-error',
          tone: 'error' as const,
          text: `Could not load the Codex history: ${err instanceof Error ? err.message : String(err)}`
        }
      ]
    })
  }
  await ensureHistory(chatId)
  return getItems(c.parsers.get(chatId) ?? createParserState())
}

async function setActive(projectKey: string, tab: string): Promise<void> {
  const c = await ready()
  c.state.activeByProject[projectKey] = tab
  void persist()
}

async function setViewing(chatId: string | null): Promise<void> {
  need().viewing = chatId
}

function assertNotElsewhere(chatId: string): void {
  if (metaFor(chatId)?.mode === 'external') {
    throw new Error('This session is running in another terminal. Use Continue here first.')
  }
}

/** Ends the process running this session elsewhere and opens the session as a chat here. */
async function takeOver(chatId: string): Promise<ChatMeta> {
  const c = await ready()
  const own = findOwn(chatId)
  const sessionId = own?.sessionId ?? (chatId.startsWith('ext:') ? chatId.slice(4) : undefined)
  if (!sessionId) throw new Error('Chat not found')
  const entry = sessionIndex().get(sessionId)
  const projectKey = own?.projectKey ?? entry?.projectKey
  if (!projectKey) throw new Error('This session has already ended. Open it from Resume a session.')
  const title = entry?.session.aiTitle ?? entry?.session.name
  if (entry) await stopSessionProcess(entry.session)
  await refreshSnapshotNow(c.getWindow)
  if (own) {
    c.state.activeByProject[projectKey] = own.chatId
    changed()
    return metaFor(own.chatId) as ChatMeta
  }
  const { chat } = await create({
    projectKey,
    resumeSessionId: sessionId,
    ...(title ? { title } : {})
  })
  return chat
}

async function openInTui(chatId: string): Promise<{ ptyId: string }> {
  const c = await ready()
  const chat = findOwn(chatId)
  if (!chat) throw new Error('Only chats started here can be opened in the terminal')
  if (isMasterChat(chat))
    throw new Error('The master chat has no terminal: its tools only exist here')
  // Already in the TUI (e.g. the renderer reloaded): hand back the running terminal so the
  // drawer re-attaches instead of starting a second clauded on the same session.
  const running = c.live.get(chatId)
  if (running?.mode === 'tui' && running.ptyId) return { ptyId: running.ptyId }
  if (isCodex(chat)) return openCodexInTui(c, chat)
  assertNotElsewhere(chatId)
  await ensureHistory(chatId)
  c.released.set(chat.sessionId, Date.now())
  c.runner.close(chatId)
  c.overlay.delete(chat.sessionId)
  const { ptyId } = await spawnPty(
    c.getWindow,
    {
      projectKey: chat.projectKey,
      cwd: chat.cwd,
      account: chat.account ?? 1,
      ...(chat.started ? { resumeSessionId: chat.sessionId } : {})
    },
    () => {
      const live = c.live.get(chatId)
      if (live) {
        live.mode = 'sdk'
        live.ptyId = undefined
      }
      c.released.set(chat.sessionId, Date.now())
      void tailChat(chatId).then(scheduleBroadcast)
    }
  )
  c.live.set(chatId, { ...(c.live.get(chatId) ?? {}), mode: 'tui', ptyId })
  scheduleBroadcast()
  return { ptyId }
}

/** `codex resume <threadId>` in the terminal drawer; the chat reloads its history on exit. */
async function openCodexInTui(c: Ctx, chat: PersistedChat): Promise<{ ptyId: string }> {
  const { chatId } = chat
  c.codex.close(chatId)
  c.overlay.delete(chat.sessionId)
  const effort = codexTurnEffort(chat.effort, chat.toggles.persistent)
  const { ptyId } = await spawnPty(
    c.getWindow,
    {
      projectKey: chat.projectKey,
      cwd: chat.cwd,
      mode: 'codex',
      codexArgs: [
        '-m',
        CODEX_MODEL,
        '-c',
        `model_reasoning_effort=${effort}`,
        '--dangerously-bypass-approvals-and-sandbox'
      ],
      ...(chat.started ? { resumeSessionId: chat.sessionId } : {})
    },
    () => {
      const live = c.live.get(chatId)
      if (live) {
        live.mode = 'sdk'
        live.ptyId = undefined
      }
      scheduleBroadcast()
      const meta = metaFor(chatId)
      if (!meta?.started) return
      void c.codex
        .history(meta)
        .then((items) => sendItems({ chatId, reset: items }))
        .catch((err) => console.error('codex history after terminal failed', err))
    }
  )
  c.live.set(chatId, { ...(c.live.get(chatId) ?? {}), mode: 'tui', ptyId })
  scheduleBroadcast()
  return { ptyId }
}

// ---------------------------------------------------------------------------
// Master chat (see ./master.ts)
// ---------------------------------------------------------------------------

/** The one pinned master chat: created on the first start, then kept in `chats.json`. */
async function ensureMasterChat(c: Ctx): Promise<void> {
  // A neutral folder; the isolation itself comes from `settingSources: []` in the query options.
  const cwd = join(app.getPath('userData'), 'master')
  await fs
    .mkdir(cwd, { recursive: true })
    .catch((err) => console.error('master folder failed', err))
  let chat = c.state.chats.find(isMasterChat)
  if (!chat) {
    const now = Date.now()
    chat = {
      chatId: randomUUID(),
      projectKey: MASTER_PROJECT_KEY,
      sessionId: randomUUID(),
      title: MASTER_TITLE,
      cwd,
      model: MASTER_MODEL,
      effort: MASTER_EFFORT,
      toggles: DEFAULT_TOGGLES,
      permissionMode: DEFAULT_PERMISSION_MODE,
      started: false,
      createdAt: now,
      updatedAt: now
    }
    c.state.chats.unshift(chat)
  }
  chat.cwd = cwd
  c.state.activeByProject[MASTER_PROJECT_KEY] = chat.chatId
  void persist()
}

async function masterProjects(): Promise<(MasterProject & { project: Project })[]> {
  return (await listProjects()).map((project) => ({
    projectKey: project.projectKey,
    name: project.name,
    basePath: localProjectPath(project),
    project
  }))
}

async function masterOptionsFor(chat: ChatMeta): Promise<Record<string, unknown> | undefined> {
  if (!isMasterChat(chat)) return undefined
  const [sdk, zod, projects] = await Promise.all([
    loadSdk(),
    loadEsm('zod', ['zod', 'index.js']),
    masterProjects().catch(() => [])
  ])
  // A new server for every query: an MCP server instance connects to one transport only.
  const server = buildMasterServer(sdk, zod.z, createMasterTools(masterService))
  return masterQueryOptions(server, masterSystemPrompt(projects))
}

function projectNameOf(projectKey: string, cwd: string): string {
  return need().snapshot?.projects.find((p) => p.projectKey === projectKey)?.name ?? basename(cwd)
}

/** What the chat waits for, in words; falls back to the kind (`question`, `plan`, `permission`). */
function waitingTextOf(chatId: string, waitingFor?: string): string | undefined {
  const pending = need().runner.pending(chatId)
  const wanted = pending.filter((p) => p.kind === waitingFor).pop() ?? pending[pending.length - 1]
  return wanted ? describePending(wanted) : waitingFor
}

function reportToMaster(
  chat: PersistedChat,
  prev: ChatMeta['status'],
  next: ChatMeta['status'],
  waitingFor?: string
): void {
  const c = need()
  if (isMasterChat(chat)) {
    if (next === 'idle') c.masterUserTurn = false
    return
  }
  c.watcher.onStatus(
    {
      chatId: chat.chatId,
      projectKey: chat.projectKey,
      projectName: projectNameOf(chat.projectKey, chat.cwd),
      title: ownMeta(chat, sessionIndex()).title
    },
    prev,
    next,
    next === 'waiting' ? waitingTextOf(chat.chatId, waitingFor) : undefined
  )
}

async function pushMasterEvent(text: string): Promise<void> {
  const c = ctx
  const master = c?.state.chats.find(isMasterChat)
  if (!c || !master) return
  await send(
    {
      chatId: master.chatId,
      text,
      attachments: [],
      toggles: { ...DEFAULT_TOGGLES, fanOut: master.toggles.fanOut }
    },
    { event: true }
  )
}

/** Last assistant text of a chat and the number of files it changed. */
async function summaryOf(chatId: string): Promise<{ text: string; changedFiles: number }> {
  const c = await ready()
  if (!chatIdentity(chatId)) throw new Error(`Unknown chat: ${chatId}`)
  let items: ChatItem[]
  if (isCodex(findOwn(chatId))) {
    items = await c.codex.history(metaFor(chatId) as ChatMeta).catch(() => [])
  } else {
    await ensureHistory(chatId)
    if (chatId.startsWith('ext:')) await tailChat(chatId)
    items = getItems(c.parsers.get(chatId) ?? createParserState())
  }
  let text = ''
  const files = new Set<string>()
  for (const item of items) {
    if (item.kind === 'assistant' && !item.streaming) text = item.markdown
    else if (item.kind === 'tool' && item.diff) files.add(item.diff.file)
  }
  return { text, changedFiles: files.size }
}

const masterService: MasterService = {
  async listSessions() {
    await ready()
    return buildMetas()
      .filter((m) => !isMasterChat(m) && m.started)
      .map((m) => {
        const waitingFor = m.waitingFor ? waitingTextOf(m.chatId, m.waitingFor) : undefined
        return {
          chatId: m.chatId,
          project: projectNameOf(m.projectKey, m.cwd),
          title: m.title,
          status: m.status,
          ...(waitingFor ? { waitingFor } : {}),
          updatedAt: m.statusUpdatedAt ?? m.updatedAt,
          model: m.model,
          external: m.mode === 'external'
        }
      })
  },

  async startSession(input) {
    if (!input.prompt.trim()) throw new Error('The prompt is empty')
    const projects = await masterProjects()
    const target = resolveProject(projects, input.projectKey)
    if (!target) {
      const known = projects.map((p) => `${p.name} (key: ${p.projectKey})`).join(', ') || 'none'
      throw new Error(`Unknown project: ${input.projectKey}. Known projects: ${known}`)
    }
    if (input.effort && !EFFORT_LEVELS.includes(input.effort)) {
      throw new Error(`Unknown effort: ${input.effort}`)
    }
    const { chat } = await create({ projectKey: target.projectKey })
    try {
      // Without model or effort the chat keeps the defaults from `create` (./defaults.ts).
      if (input.model || input.effort) {
        await update(chat.chatId, {
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {})
        })
      }
      await send({
        chatId: chat.chatId,
        text: input.prompt,
        attachments: [],
        toggles: DEFAULT_TOGGLES,
        ...(input.worktree
          ? {
              workspace: {
                newWorktree: true,
                newBranch: true,
                branchName: suggestBranchName(input.prompt)
              }
            }
          : {})
      })
    } catch (err) {
      await close(chat.chatId)
      throw err
    }
    return {
      chatId: chat.chatId,
      title: findOwn(chat.chatId)?.title ?? chat.title,
      project: target.name
    }
  },

  async sendToSession(chatId, text) {
    await ready()
    const own = findOwn(chatId)
    if (!own || isMasterChat(own)) throw new Error(`Unknown chat: ${chatId}`)
    if (!text.trim()) throw new Error('The message is empty')
    const busy = metaFor(chatId)?.status !== 'idle'
    await send({ chatId, text, attachments: [], toggles: own.toggles })
    return busy ? 'queued' : 'sent'
  },

  async answerSession(chatId, reply) {
    const c = await ready()
    const own = findOwn(chatId)
    if (!own || isMasterChat(own)) throw new Error(`Unknown chat: ${chatId}`)
    const request = c.runner.pending(chatId)[0]
    if (!request) throw new Error('This session does not wait for an answer right now.')
    if (request.kind === 'question') {
      if (!reply.answers) throw new Error('This is a question: give `answers`.')
      await answer(chatId, request.toolUseId, reply.answers)
      return 'Answered the question. The session continues.'
    }
    if (reply.approve === undefined) throw new Error(`This is a ${request.kind}: give \`approve\`.`)
    if (request.kind === 'plan') {
      await decidePlan(
        chatId,
        request.toolUseId,
        reply.approve
          ? { approve: true }
          : { approve: false, feedback: reply.message ?? 'The user rejected the plan.' }
      )
      return reply.approve ? 'Plan approved. The session continues.' : 'Plan rejected.'
    }
    await decidePermission(
      chatId,
      request.toolUseId,
      reply.approve
        ? { allow: true }
        : { allow: false, ...(reply.message ? { message: reply.message } : {}) }
    )
    return reply.approve ? 'Allowed. The session continues.' : 'Denied.'
  },

  sessionSummary: summaryOf,

  userSpoke: () => ctx?.masterUserTurn ?? false
}

async function shutdown(): Promise<void> {
  const c = ctx
  if (!c) return
  c.runner.closeAll()
  c.codex.closeAll()
  for (const t of c.rateTimers) {
    clearTimeout(t)
    clearInterval(t)
  }
  c.unsubscribe()
  setStatusOverlayProvider(null)
  if (c.broadcastTimer) clearTimeout(c.broadcastTimer)
  c.broadcastTimer = null
  await c.saveChain.catch(() => {})
  ctx = null
}

export const chatService = {
  list,
  create,
  update,
  send,
  interrupt,
  cancelQueued,
  answer,
  decidePlan,
  decidePermission,
  rewind,
  restart,
  listSessions,
  listCommands,
  getRateLimits,
  close,
  history,
  setActive,
  setViewing,
  openInTui,
  takeOver,
  shutdown
}
