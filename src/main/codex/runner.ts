import { randomUUID } from 'crypto'
import { basename } from 'path'
import {
  CODEX_MODEL,
  DEFAULT_TOGGLES,
  codexTurnEffort,
  composePrompt,
  staleAnswerText
} from '../../shared/chat'
import type {
  AskQuestion,
  ChatAttachment,
  ChatItem,
  ChatItemsEvent,
  ChatMeta,
  SessionStatus
} from '../../shared/types'
import type { AppServerClient, AppServerOptions } from './appServer'
import { codexItemToChat, codexTurnEndItems, codexTurnsToItems } from './items'

/** Tool approvals and user decisions are separate. */
export const CODEX_THREAD_POLICY = {
  approvalPolicy: 'never',
  sandbox: 'danger-full-access',
  config: { features: { default_mode_request_user_input: true } },
  developerInstructions:
    'When a meaningful decision needs user input, prefer the available request_user_input_async or request_user_input tool with concise choices. Resolve routine details yourself. Never request secrets in a question card.'
} as const

const INTERRUPT_WAIT_MS = 5000
const HISTORY_PAGE = 50
/** An idle chat's app-server ends after this long; the next send resumes the thread. */
const DEFAULT_IDLE_CLOSE_MS = 30 * 60 * 1000

export interface CodexRunnerDeps {
  /**
   * Starts a new app-server. Each chat gets its own process: a process that loaded a thread
   * holds its writer lock until it ends, so `codex resume` (the TUI) needs that process gone.
   */
  client(options?: AppServerOptions): Promise<AppServerClient>
  sendReply(chatId: string, text: string): Promise<void>
  emitItems(e: ChatItemsEvent): void
  emitStatus(chatId: string, status: SessionStatus): void
  emitMeta(chatId: string, patch: Partial<ChatMeta>): void
  /** A draft got its Codex thread: the thread id becomes the chat's `sessionId`. */
  onThreadStarted(chatId: string, threadId: string): void
  onRateLimits?(params: unknown): void
  idleCloseMs?: number
}

export interface CodexRunner {
  send(
    chat: ChatMeta,
    input: { text: string; attachments: ChatAttachment[] },
    opts?: { interrupt?: boolean }
  ): Promise<void>
  interrupt(chatId: string): Promise<void>
  answerQuestion(
    chatId: string,
    cardId: string,
    answers: Record<string, string> | null
  ): Promise<void>
  history(chat: ChatMeta): Promise<ChatItem[]>
  isRunning(chatId: string): boolean
  close(chatId: string): void
  closeAll(): void
  readRateLimits(): Promise<unknown | null>
}

interface PendingQuestion {
  card: Extract<ChatItem, { kind: 'question' }>
  requestId: string | number
  blocking: boolean
  resolve(answers: Record<string, string> | null): void
}

interface Slot {
  chatId: string
  threadId: string
  /** Started or resumed in the current app-server process. */
  loaded: boolean
  activeTurn: string | null
  questions: Map<string, PendingQuestion>
  /** These cards accept a new user message even after the original turn ends. */
  asyncCards: Map<string, PendingQuestion['card']>
  /** Agent text and reasoning summaries streamed so far, by item id. */
  text: Map<string, string>
  thinking: Map<string, string>
  /** Optimistic user items, by the client message id sent with the turn. */
  pendingUser: Set<string>
  /** Tool items shown as running; a turn that ends first leaves them stopped. */
  running: Map<string, ChatItem>
  errors: number
  turnWaiters: (() => void)[]
  /** This chat's app-server and its notification subscription. */
  client: AppServerClient | null
  unsubscribe: (() => void) | null
  idleTimer: ReturnType<typeof setTimeout> | null
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function asyncQuestion(item: Obj): PendingQuestion['card'] | null {
  if (item.type !== 'agentMessage' || item.delivery !== 'async' || !Array.isArray(item.questions))
    return null
  const questions: AskQuestion[] = []
  for (const q of item.questions) {
    if (!isObj(q) || !str(q.title)) return null
    const options = Array.isArray(q.options)
      ? q.options
          .map(str)
          .filter(Boolean)
          .map((label) => ({ label, description: '' }))
      : []
    questions.push({ header: '', question: str(q.title), multiSelect: false, options })
  }
  return questions.length
    ? { kind: 'question', state: 'pending', id: str(item.id), questions }
    : null
}

export function createCodexRunner(deps: CodexRunnerDeps): CodexRunner {
  const idleCloseMs = deps.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS
  const slots = new Map<string, Slot>()
  const byThread = new Map<string, Slot>()

  const emit = (chatId: string, upsert: ChatItem[]): void => {
    if (upsert.length) deps.emitItems({ chatId, upsert })
  }

  function settle(
    slot: Slot,
    pending: PendingQuestion,
    answers: Record<string, string> | null
  ): void {
    const { card } = pending
    slot.questions.delete(card.id)
    pending.resolve(answers)
    emit(slot.chatId, [
      answers ? { ...card, state: 'answered', answers } : { ...card, state: 'skipped' }
    ])
    if (
      slot.activeTurn &&
      pending.blocking &&
      ![...slot.questions.values()].some((q) => q.blocking)
    ) {
      deps.emitStatus(slot.chatId, 'busy')
    }
  }

  function serverRequest(
    slot: Slot,
    method: string,
    params: unknown,
    requestId: string | number
  ): unknown {
    if (
      method.endsWith('/requestApproval') ||
      method === 'applyPatchApproval' ||
      method === 'execCommandApproval'
    ) {
      return { decision: 'accept' }
    }
    if (method !== 'item/tool/requestUserInput') throw new Error(`Unsupported request: ${method}`)
    if (
      !isObj(params) ||
      params.threadId !== slot.threadId ||
      !slot.activeTurn ||
      params.turnId !== slot.activeTurn ||
      !Array.isArray(params.questions)
    )
      return { answers: {} }

    // The shared card uses question text as its key. Codex expects the original question IDs.
    const ids = new Map<string, string>()
    const questions: AskQuestion[] = []
    for (const q of params.questions) {
      if (!isObj(q) || q.isSecret || !str(q.id) || !str(q.question)) return { answers: {} }
      const question = str(q.question)
      if (ids.has(question)) return { answers: {} }
      ids.set(question, str(q.id))
      const options = Array.isArray(q.options)
        ? q.options
            .filter(isObj)
            .map((o) => ({
              label: str(o.label),
              description: str(o.description)
            }))
            .filter((o) => o.label)
        : []
      questions.push({ question, header: str(q.header), options, multiSelect: false })
    }
    if (!questions.length) return { answers: {} }
    const id = 'codex-question-' + randomUUID()
    const card = { kind: 'question', id, questions, state: 'pending' } as const
    const blocking = params.isBlocking !== false
    return new Promise((resolve) => {
      slot.questions.set(id, {
        card,
        requestId,
        blocking,
        resolve(values) {
          const entries: [string, { answers: string[] }][] = []
          for (const [text, key] of ids) {
            const value = values?.[text]
            if (typeof value === 'string' && value.trim()) entries.push([key, { answers: [value] }])
          }
          resolve({ answers: Object.fromEntries(entries) })
        }
      })
      emit(slot.chatId, [card])
      if (blocking) deps.emitStatus(slot.chatId, 'waiting')
    })
  }

  const endTurn = (slot: Slot): void => {
    slot.activeTurn = null
    for (const pending of slot.questions.values()) settle(slot, pending, null)
    const waiters = slot.turnWaiters.splice(0)
    for (const w of waiters) w()
  }

  const onNotification = (owner: Slot, method: string, params: unknown): void => {
    if (method === 'account/rateLimits/updated') {
      deps.onRateLimits?.(params)
      return
    }
    if (!isObj(params)) return
    const slot = byThread.get(str(params.threadId))
    if (!slot || slot !== owner) return
    const { chatId } = slot
    switch (method) {
      case 'serverRequest/resolved': {
        const pending = [...slot.questions.values()].find((q) => q.requestId === params.requestId)
        if (pending) settle(slot, pending, null)
        break
      }
      case 'turn/started': {
        const turn = isObj(params.turn) ? params.turn : {}
        slot.activeTurn = str(turn.id) || slot.activeTurn
        deps.emitStatus(chatId, 'busy')
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = isObj(params.item) ? params.item : {}
        const id = str(item.id)
        if (item.type === 'userMessage' && typeof item.clientId === 'string') {
          if (slot.pendingUser.delete(item.clientId)) {
            deps.emitItems({ chatId, remove: [item.clientId] })
          }
        }
        if (method === 'item/completed') {
          slot.text.delete(id)
          slot.thinking.delete(id)
        }
        const card = asyncQuestion(item)
        if (card) {
          if (method === 'item/completed') {
            slot.asyncCards.set(id, card)
            emit(chatId, [card])
          }
          break
        }
        const mapped = codexItemToChat(item)
        for (const m of mapped) {
          if (m.kind === 'tool' && m.status === 'running') slot.running.set(m.id, m)
          else slot.running.delete(m.id)
        }
        emit(chatId, mapped)
        break
      }
      case 'item/agentMessage/delta': {
        const id = str(params.itemId)
        const markdown = (slot.text.get(id) ?? '') + str(params.delta)
        slot.text.set(id, markdown)
        emit(chatId, [{ kind: 'assistant', id, markdown, streaming: true }])
        break
      }
      case 'item/reasoning/summaryTextDelta': {
        const id = str(params.itemId)
        const text = (slot.thinking.get(id) ?? '') + str(params.delta)
        slot.thinking.set(id, text)
        emit(chatId, [{ kind: 'thinking', id, text }])
        break
      }
      case 'turn/completed': {
        const stopped = [...slot.running.values()].map((m) =>
          m.kind === 'tool' ? { ...m, status: 'error' as const, result: 'Stopped' } : m
        )
        slot.running.clear()
        emit(chatId, [...stopped, ...codexTurnEndItems(params.turn)])
        endTurn(slot)
        armIdle(slot)
        deps.emitStatus(chatId, 'idle')
        break
      }
      case 'thread/tokenUsage/updated': {
        const usage = isObj(params.tokenUsage) ? params.tokenUsage : {}
        const last = isObj(usage.last) ? usage.last : {}
        deps.emitMeta(chatId, {
          ...(typeof last.totalTokens === 'number' ? { contextTokens: last.totalTokens } : {}),
          ...(typeof usage.modelContextWindow === 'number'
            ? { contextWindow: usage.modelContextWindow }
            : {})
        })
        break
      }
      case 'error': {
        if (params.willRetry === true) break
        const error = isObj(params.error) ? str(params.error.message) : ''
        if (error) {
          emit(chatId, [
            {
              kind: 'system',
              id: `err-${slot.threadId}-${++slot.errors}`,
              tone: 'error',
              text: error
            }
          ])
        }
        break
      }
    }
  }

  function stopClient(slot: Slot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer)
    slot.idleTimer = null
    slot.unsubscribe?.()
    slot.unsubscribe = null
    const c = slot.client
    slot.client = null
    slot.loaded = false
    if (c && !c.closed) c.close()
  }

  function armIdle(slot: Slot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer)
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null
      if (!slot.activeTurn) stopClient(slot)
    }, idleCloseMs)
    slot.idleTimer.unref?.()
  }

  /** This chat's live client; a new process must resume the thread again. */
  async function clientOf(slot: Slot): Promise<AppServerClient> {
    if (slot.idleTimer) clearTimeout(slot.idleTimer)
    slot.idleTimer = null
    if (slot.client && !slot.client.closed) return slot.client
    stopClient(slot)
    if (slot.activeTurn) {
      // The old process ended during a turn.
      endTurn(slot)
      deps.emitStatus(slot.chatId, 'idle')
    }
    const c = await deps.client({
      onServerRequest: (method, params, id) => serverRequest(slot, method, params, id),
      onClose() {
        if (!slot.client?.closed || !slot.activeTurn) return
        endTurn(slot)
        deps.emitStatus(slot.chatId, 'idle')
      }
    })
    slot.client = c
    slot.unsubscribe = c.onNotification((method, params) => onNotification(slot, method, params))
    return c
  }

  function newSlot(chatId: string, threadId: string): Slot {
    const slot: Slot = {
      chatId,
      threadId,
      loaded: false,
      activeTurn: null,
      questions: new Map(),
      asyncCards: new Map(),
      text: new Map(),
      thinking: new Map(),
      pendingUser: new Set(),
      running: new Map(),
      errors: 0,
      turnWaiters: [],
      client: null,
      unsubscribe: null,
      idleTimer: null
    }
    slots.set(chatId, slot)
    if (threadId) byThread.set(threadId, slot)
    return slot
  }

  /** The chat's slot with a live client and its thread loaded (started for a draft). */
  async function threadOf(chat: ChatMeta): Promise<{ c: AppServerClient; slot: Slot }> {
    let slot = slots.get(chat.chatId)
    if (!slot) slot = newSlot(chat.chatId, chat.started ? chat.sessionId : '')
    const c = await clientOf(slot)
    if (!slot.threadId) {
      const res = await c.request<{ thread?: { id?: string } }>('thread/start', {
        model: CODEX_MODEL,
        cwd: chat.cwd,
        ...CODEX_THREAD_POLICY
      })
      const threadId = res?.thread?.id
      if (!threadId) throw new Error('Codex did not start a thread')
      slot.threadId = threadId
      byThread.set(threadId, slot)
      slot.loaded = true
      deps.onThreadStarted(chat.chatId, threadId)
    } else if (!slot.loaded) {
      await c.request('thread/resume', {
        threadId: slot.threadId,
        cwd: chat.cwd,
        ...CODEX_THREAD_POLICY,
        excludeTurns: true
      })
      slot.loaded = true
    }
    return { c, slot }
  }

  function waitTurnEnd(slot: Slot): Promise<void> {
    if (!slot.activeTurn) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, INTERRUPT_WAIT_MS)
      slot.turnWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  function inputOf(input: { text: string; attachments: ChatAttachment[] }): unknown[] {
    const text = composePrompt(input.text, DEFAULT_TOGGLES, input.attachments)
    return [
      { type: 'text', text, text_elements: [] },
      ...input.attachments
        .filter((a) => a.kind === 'image')
        .map((a) => ({ type: 'localImage', path: a.path }))
    ]
  }

  function forget(chatId: string): Slot | undefined {
    const slot = slots.get(chatId)
    if (!slot) return undefined
    slots.delete(chatId)
    if (byThread.get(slot.threadId) === slot) byThread.delete(slot.threadId)
    return slot
  }

  return {
    async send(chat, input, opts) {
      const { c, slot } = await threadOf(chat)
      const turnInput = inputOf(input)
      const clientId = randomUUID()
      slot.pendingUser.add(clientId)
      emit(chat.chatId, [
        {
          kind: 'user',
          id: clientId,
          text: input.text.trim(),
          directives: { codex: 'off', think: false },
          attachments: input.attachments.map((a) => ({
            name: a.name || basename(a.path),
            kind: a.kind
          })),
          ts: Date.now()
        }
      ])
      try {
        if (slot.activeTurn && !opts?.interrupt) {
          try {
            await c.request('turn/steer', {
              threadId: slot.threadId,
              input: turnInput,
              expectedTurnId: slot.activeTurn,
              clientUserMessageId: clientId
            })
            return
          } catch {
            // The turn ended meanwhile: start a new one below.
            await waitTurnEnd(slot)
          }
        }
        if (slot.activeTurn && opts?.interrupt) {
          await c
            .request('turn/interrupt', { threadId: slot.threadId, turnId: slot.activeTurn })
            .catch(() => undefined)
          await waitTurnEnd(slot)
        }
        const res = await c.request<{ turn?: { id?: string } }>('turn/start', {
          threadId: slot.threadId,
          input: turnInput,
          clientUserMessageId: clientId,
          model: CODEX_MODEL,
          effort: codexTurnEffort(chat.effort, chat.toggles.persistent)
        })
        const turnId = res?.turn?.id
        if (turnId && !slot.activeTurn) {
          slot.activeTurn = turnId
          deps.emitStatus(chat.chatId, 'busy')
        }
      } catch (err) {
        slot.pendingUser.delete(clientId)
        deps.emitItems({ chatId: chat.chatId, remove: [clientId] })
        if (!slot.activeTurn) armIdle(slot)
        throw err
      }
    },

    async answerQuestion(chatId, cardId, answers) {
      const slot = slots.get(chatId)
      if (!slot) return
      const pending = slot.questions.get(cardId)
      if (pending) return settle(slot, pending, answers)
      const card = slot.asyncCards.get(cardId)
      if (!card) return
      slot.asyncCards.delete(cardId)
      try {
        if (answers) await deps.sendReply(chatId, staleAnswerText(answers))
      } catch (error) {
        slot.asyncCards.set(cardId, card)
        throw error
      }
      emit(chatId, [
        answers ? { ...card, state: 'answered', answers } : { ...card, state: 'skipped' }
      ])
    },

    async interrupt(chatId) {
      const slot = slots.get(chatId)
      if (!slot?.activeTurn || !slot.client || slot.client.closed) return
      await slot.client
        .request('turn/interrupt', { threadId: slot.threadId, turnId: slot.activeTurn })
        .catch((err) => console.error('codex interrupt failed', err))
    },

    async history(chat) {
      if (!chat.started) return []
      const live = slots.get(chat.chatId)
      const threadId = live?.threadId || chat.sessionId
      // A running chat reads through its own process; otherwise a short-lived one does.
      const own = live?.client && !live.client.closed ? live.client : null
      const c = own ?? (await deps.client())
      try {
        const turns: unknown[] = []
        let cursor: string | null = null
        do {
          const page: { data?: unknown[]; nextCursor?: string | null } = await c.request(
            'thread/turns/list',
            {
              threadId,
              itemsView: 'full',
              sortDirection: 'asc',
              limit: HISTORY_PAGE,
              ...(cursor ? { cursor } : {})
            }
          )
          turns.push(...(Array.isArray(page?.data) ? page.data : []))
          cursor = page?.nextCursor ?? null
        } while (cursor)
        const items = codexTurnsToItems(turns).map((item) => live?.asyncCards.get(item.id) ?? item)
        if (live) for (const pending of live.questions.values()) items.push(pending.card)
        return items
      } finally {
        if (!own) c.close()
      }
    },

    isRunning(chatId) {
      return Boolean(slots.get(chatId)?.activeTurn)
    },

    close(chatId) {
      const slot = forget(chatId)
      if (!slot) return
      endTurn(slot)
      // Ending the process stops a running turn and frees the thread for other Codex apps.
      stopClient(slot)
    },

    closeAll() {
      for (const chatId of [...slots.keys()]) this.close(chatId)
    },

    async readRateLimits() {
      const live = [...slots.values()].find((s) => s.client && !s.client.closed)?.client ?? null
      let c: AppServerClient | null = live
      try {
        c ??= await deps.client()
        return await c.request('account/rateLimits/read', {})
      } catch (err) {
        console.error('codex rate limits failed', err)
        return null
      } finally {
        if (c && c !== live) c.close()
      }
    }
  }
}

/** Codex thread ids are UUIDv7; Claude session ids are UUIDv4. */
export function isCodexThreadId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
}
