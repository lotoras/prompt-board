import { spawn, spawnSync } from 'child_process'
import type { Readable, Writable } from 'stream'

/**
 * JSON-RPC 2.0 client for `codex app-server` (one JSON message per line over stdio).
 * The protocol types come from `codex app-server generate-ts`; this module stays untyped at the
 * edge and the callers narrow what they read.
 */

export interface AppServerProcess {
  stdin: Writable
  stdout: Readable
  on(event: 'exit', cb: (code: number | null) => void): unknown
}

export interface AppServerClient {
  request<T = unknown>(method: string, params?: unknown): Promise<T>
  notify(method: string, params?: unknown): void
  onNotification(cb: (method: string, params: unknown) => void): () => void
  /** True after the process exited (or `close()`). */
  readonly closed: boolean
  close(): void
}

export interface AppServerOptions {
  /** Answers a request the server sends to the client (approvals, user input). */
  onServerRequest?(
    method: string,
    params: unknown,
    requestId: string | number
  ): unknown | Promise<unknown>
  onClose?(): void
  /** Ends the process; the default ends stdin. */
  kill?(): void
}

type Msg = {
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string }
}

const METHOD_NOT_FOUND = -32601

export function createAppServerClient(
  proc: AppServerProcess,
  opts: AppServerOptions = {}
): AppServerClient {
  let nextId = 0
  let buffer = ''
  let closed = false
  const open = new Map<number | string, { resolve(v: unknown): void; reject(e: Error): void }>()
  const listeners = new Set<(method: string, params: unknown) => void>()

  const write = (msg: Record<string, unknown>): void => {
    if (closed) return
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
    } catch (err) {
      console.error('codex app-server write failed', err)
    }
  }

  const answer = async (msg: Msg): Promise<void> => {
    const method = msg.method as string
    try {
      if (!opts.onServerRequest) throw new Error(`Unsupported request: ${method}`)
      const result = await opts.onServerRequest(method, msg.params, msg.id!)
      write({ id: msg.id, result: result ?? null })
    } catch (err) {
      write({
        id: msg.id,
        error: { code: METHOD_NOT_FOUND, message: err instanceof Error ? err.message : String(err) }
      })
    }
  }

  const handle = (line: string): void => {
    if (!line.trim()) return
    let msg: Msg
    try {
      msg = JSON.parse(line) as Msg
    } catch {
      return
    }
    if (typeof msg !== 'object' || msg === null) return
    const hasId = msg.id !== undefined && msg.id !== null
    if (hasId && typeof msg.method === 'string') {
      void answer(msg)
    } else if (hasId) {
      const waiter = open.get(msg.id as number | string)
      if (!waiter) return
      open.delete(msg.id as number | string)
      if (msg.error) waiter.reject(new Error(msg.error.message ?? 'Codex request failed'))
      else waiter.resolve(msg.result)
    } else if (typeof msg.method === 'string') {
      for (const cb of [...listeners]) {
        try {
          cb(msg.method, msg.params)
        } catch (err) {
          console.error('codex notification handler failed', err)
        }
      }
    }
  }

  proc.stdout.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString()
    let at: number
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      handle(line)
    }
  })

  const shutDown = (reason: string): void => {
    if (closed) return
    closed = true
    for (const waiter of open.values()) waiter.reject(new Error(reason))
    open.clear()
    opts.onClose?.()
  }

  proc.on('exit', () => shutDown('Codex app-server exited'))

  return {
    request<T>(method: string, params?: unknown): Promise<T> {
      if (closed) return Promise.reject(new Error('Codex app-server is not running'))
      const id = ++nextId
      return new Promise<T>((resolve, reject) => {
        open.set(id, { resolve: resolve as (v: unknown) => void, reject })
        write({ id, method, ...(params !== undefined ? { params } : {}) })
      })
    },
    notify(method, params) {
      write({ method, ...(params !== undefined ? { params } : {}) })
    },
    onNotification(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    get closed() {
      return closed
    },
    close() {
      if (closed) return
      if (opts.kill) opts.kill()
      else proc.stdin.end()
      shutDown('Codex app-server closed')
    }
  }
}

const CLIENT_NAME = 'codex-client'
const CLIENT_VERSION = '1.0.0'

/**
 * Starts `codex app-server` and runs the handshake. On Windows `codex` is an npm `.cmd`
 * shim, so it runs through cmd.exe; ending it needs `taskkill /T` (killing cmd.exe alone
 * leaves the real process running).
 */
export async function startCodexAppServer(opts: AppServerOptions = {}): Promise<AppServerClient> {
  const win = process.platform === 'win32'
  const child = win
    ? spawn('cmd.exe', ['/d', '/s', '/c', 'codex app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    : spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr?.on('data', () => {
    // Codex logs to stderr; drop it (errors arrive as JSON-RPC messages).
  })
  const started = new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  const client = createAppServerClient(child as unknown as AppServerProcess, {
    ...opts,
    kill: () => {
      try {
        child.stdin?.end()
      } catch {
        // already closed
      }
      if (win && child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
      } else child.kill()
    }
  })
  await started
  await client.request('initialize', { clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION } })
  client.notify('initialized')
  return client
}
