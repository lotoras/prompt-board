import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createAppServerClient } from '../../src/main/codex/appServer'

// ---------------------------------------------------------------------------
// Fake `codex app-server` process: stdin/stdout PassThroughs + an `exit` event
// ---------------------------------------------------------------------------

function fakeProc() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const proc = Object.assign(new EventEmitter(), { stdin, stdout })
  /** Every JSON line the client wrote to stdin. */
  const written: any[] = []
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) written.push(JSON.parse(line))
    }
  })
  return {
    proc,
    written,
    /** Write one message (as one line) from the server. */
    send: (msg: unknown) => stdout.write(JSON.stringify(msg) + '\n'),
    raw: (text: string) => stdout.write(text),
    exit: (code = 1) => proc.emit('exit', code, null)
  }
}

async function nextWritten(written: any[], count: number): Promise<any> {
  await vi.waitFor(() => expect(written.length).toBeGreaterThanOrEqual(count))
  return written[count - 1]
}

describe('appServer request / response', () => {
  it('writes a JSON-RPC 2.0 request line and resolves with the result', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    const p = client.request('thread/start', { cwd: 'C:\\work' })
    const req = await nextWritten(f.written, 1)
    expect(req).toMatchObject({
      jsonrpc: '2.0',
      method: 'thread/start',
      params: { cwd: 'C:\\work' }
    })
    expect(req.id).toBeDefined()
    f.send({ jsonrpc: '2.0', id: req.id, result: { thread: { id: 'T1' } } })
    await expect(p).resolves.toEqual({ thread: { id: 'T1' } })
  })

  it('matches responses to requests by id, in any order', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    const a = client.request('a', {})
    const b = client.request('b', {})
    const [ra, rb] = [await nextWritten(f.written, 1), await nextWritten(f.written, 2)]
    expect(ra.id).not.toEqual(rb.id)
    const byMethod = Object.fromEntries(f.written.map((m) => [m.method, m.id]))
    f.send({ jsonrpc: '2.0', id: byMethod.b, result: 'B' })
    f.send({ jsonrpc: '2.0', id: byMethod.a, result: 'A' })
    await expect(a).resolves.toBe('A')
    await expect(b).resolves.toBe('B')
  })

  it('rejects with the error message on an error response', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    const p = client.request('turn/start', {})
    const req = await nextWritten(f.written, 1)
    f.send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'thread not found' } })
    await expect(p).rejects.toThrow('thread not found')
  })
})

describe('appServer notify', () => {
  it('writes a notification without an id', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    client.notify('initialized')
    const msg = await nextWritten(f.written, 1)
    expect(msg).toMatchObject({ jsonrpc: '2.0', method: 'initialized' })
    expect(msg).not.toHaveProperty('id')
  })
})

describe('appServer notifications', () => {
  it('delivers server notifications to every subscriber until it unsubscribes', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    const a = vi.fn()
    const b = vi.fn()
    const offA = client.onNotification(a)
    client.onNotification(b)
    f.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'T1' } })
    await vi.waitFor(() => expect(b).toHaveBeenCalledTimes(1))
    expect(a).toHaveBeenCalledWith('turn/started', { threadId: 'T1' })
    expect(b).toHaveBeenCalledWith('turn/started', { threadId: 'T1' })

    offA()
    f.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'T1' } })
    await vi.waitFor(() => expect(b).toHaveBeenCalledTimes(2))
    expect(a).toHaveBeenCalledTimes(1)
  })

  it('joins a line split across chunks', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    const cb = vi.fn()
    client.onNotification(cb)
    const line = JSON.stringify({ jsonrpc: '2.0', method: 'item/started', params: { n: 1 } }) + '\n'
    f.raw(line.slice(0, 15))
    await new Promise((r) => setTimeout(r, 5))
    expect(cb).not.toHaveBeenCalled()
    f.raw(line.slice(15))
    await vi.waitFor(() => expect(cb).toHaveBeenCalledWith('item/started', { n: 1 }))
  })

  it('handles two messages in one chunk', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    const cb = vi.fn()
    client.onNotification(cb)
    f.raw(
      JSON.stringify({ jsonrpc: '2.0', method: 'one', params: {} }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', method: 'two', params: {} }) +
        '\n'
    )
    await vi.waitFor(() => expect(cb).toHaveBeenCalledTimes(2))
    expect(cb.mock.calls.map((c) => c[0])).toEqual(['one', 'two'])
  })

  it('ignores non-JSON lines and keeps reading', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    const cb = vi.fn()
    client.onNotification(cb)
    f.raw('WARN something went to stdout\n')
    f.raw('{not json\n')
    f.send({ jsonrpc: '2.0', method: 'after', params: { ok: true } })
    await vi.waitFor(() => expect(cb).toHaveBeenCalledWith('after', { ok: true }))
    expect(cb).toHaveBeenCalledTimes(1)
  })
})

describe('appServer server requests', () => {
  const approval = {
    jsonrpc: '2.0',
    id: 77,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'T1', itemId: 'x' }
  }

  it('answers with the onServerRequest result', async () => {
    const f = fakeProc()
    const onServerRequest = vi.fn(() => ({ decision: 'decline' }))
    createAppServerClient(f.proc as any, { onServerRequest })
    f.send(approval)
    const reply = await nextWritten(f.written, 1)
    expect(onServerRequest).toHaveBeenCalledWith(approval.method, approval.params, approval.id)
    expect(reply).toMatchObject({ id: 77, result: { decision: 'decline' } })
    expect(reply).not.toHaveProperty('error')
  })

  it('awaits an async onServerRequest', async () => {
    const f = fakeProc()
    createAppServerClient(f.proc as any, {
      onServerRequest: async () => ({ decision: 'cancel' })
    })
    f.send(approval)
    const reply = await nextWritten(f.written, 1)
    expect(reply).toMatchObject({ id: 77, result: { decision: 'cancel' } })
  })

  it('answers -32601 when there is no handler', async () => {
    const f = fakeProc()
    createAppServerClient(f.proc as any)
    f.send({ ...approval, id: 'srv-1', method: 'some/unknown' })
    const reply = await nextWritten(f.written, 1)
    expect(reply).toMatchObject({ id: 'srv-1', error: { code: -32601 } })
    expect(typeof reply.error.message).toBe('string')
  })

  it('answers -32601 when the handler throws', async () => {
    const f = fakeProc()
    createAppServerClient(f.proc as any, {
      onServerRequest: () => {
        throw new Error('unsupported')
      }
    })
    f.send(approval)
    const reply = await nextWritten(f.written, 1)
    expect(reply).toMatchObject({ id: 77, error: { code: -32601 } })
  })
})

describe('appServer exit', () => {
  it('rejects every open request and sets closed', async () => {
    const f = fakeProc()
    const client = createAppServerClient(f.proc as any)
    expect(client.closed).toBe(false)
    const a = client.request('turn/start', {})
    const b = client.request('thread/resume', {})
    const ea = expect(a).rejects.toThrow()
    const eb = expect(b).rejects.toThrow()
    await nextWritten(f.written, 2)
    f.exit(1)
    await ea
    await eb
    expect(client.closed).toBe(true)
  })
})
