import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import { describe, expect, it } from 'vitest'
import { bridge } from '../src/http-bridge.ts'
import { Peer } from '../src/peer.ts'

const PEER = new Peer(new Context(), { principal: { kind: 'owner' } })

describe('HTTP bridge abort', () => {
  it.each([
    { unfinished: false, compression: 'none' },
    { unfinished: true, compression: 'none' },
    { unfinished: false, compression: 'gzip' },
    { unfinished: true, compression: 'gzip' },
  ] as const)('delivers the complete early streaming refusal on a real socket ($compression, unfinished=$unfinished)', async ({ unfinished, compression }) => {
    const ctx = new Context()
    const clientAgent = new HttpAgent({ keepAlive: true })
    try {
      ctx.plugin(HttpServer, HttpServer.Config({ host: '127.0.0.1', port: 0, compression }))
      await expect.poll(() => ctx.get('webServer')?.port).toBeGreaterThan(0)
      const server = ctx.get('webServer')!
      // This synthetic refusal route owns no protected data or real upload.
      server.register({ kind: 'exact', path: '/api/fixture', auth: 'anonymous', handler: (req, res) => bridge(req, res, {
        requestBodyMode: () => 'streaming',
        fetch: async (input) => {
          expect(input.bodyUsed).toBe(false)
          return new Response('attachment upload refused', { status: 403 })
        },
      }, PEER) })
      const closed = Promise.withResolvers<undefined>()
      interface Refusal {
        status: number | undefined
        body: string
        complete: boolean
        encoding: string | undefined
        connection: string | undefined
      }
      const result = await new Promise<Refusal>((resolve, reject) => {
        const client = httpRequest({
          host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/fixture',
          headers: { 'content-length': unfinished ? 65536 : 3, 'accept-encoding': 'gzip' },
          agent: clientAgent,
        }, (response) => {
          const chunks: Buffer[] = []
          response.on('data', chunk => chunks.push(chunk))
          response.on('error', reject)
          response.on('end', () => {
            try {
              const encoded = Buffer.concat(chunks)
              const body = response.headers['content-encoding'] === 'gzip' ? gunzipSync(encoded) : encoded
              resolve({ status: response.statusCode, body: body.toString(), complete: response.complete,
                encoding: response.headers['content-encoding'], connection: response.headers.connection })
            } catch (error) { reject(error) }
          })
        })
        client.on('error', reject)
        client.once('socket', (socket) => { socket.once('close', () => closed.resolve(undefined)) })
        client.setTimeout(3000, () => client.destroy(new Error('refusal did not settle')))
        if (unfinished) client.write('abc')
        else client.end('abc')
      })
      expect(result).toEqual({ status: 403, body: 'attachment upload refused', complete: true,
        encoding: compression === 'gzip' ? 'gzip' : undefined, connection: 'close' })
      await closed.promise
    } finally {
      clientAgent.destroy()
      await ctx.fiber.dispose()
    }
  })

  it('destroys a declared-oversize request instead of draining it', async () => {
    const destroyed: true[] = []
    const request = Readable.from([]) as IncomingMessage
    Object.assign(request, {
      url: '/api/session.prompt',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '999999' },
      destroy: () => { destroyed.push(true) },
    })
    let status: number | undefined
    let headers: unknown
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead(code: number, values?: unknown) { status = code; headers = values; return this },
      write() { return true },
      end(this: { writableEnded: boolean }) { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    await bridge(request, response, {
      requestBodyMode: () => 'buffered',
      fetch: () => { throw new Error('a rejected request must never reach the handler') },
    }, PEER, 1000)
    // The socket must not stay parked draining a body the client can trickle
    // at will after the rejection — same discipline as the chunked overrun.
    expect(status).toBe(413)
    expect(headers).toMatchObject({ connection: 'close' })
    expect(destroyed).toHaveLength(1)
  })

  it('aborts a pending native picker request when the browser disconnects', async () => {
    const body = JSON.stringify({
      type: 'client-request', rpcId: 'picker-1', method: 'directoryPicker/pick', payload: { args: {} },
    })
    const request = Readable.from([Buffer.from(body)]) as IncomingMessage
    Object.assign(request, {
      url: '/api/directoryPicker/pick',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })

    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead() { return this },
      write() { return true },
      end() { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    let resolveStarted!: () => void
    const started = new Promise<void>((resolve) => { resolveStarted = resolve })
    let carrierSignal: AbortSignal | undefined
    const pending = bridge(request, response, {
      requestBodyMode: () => 'buffered',
      fetch: async (input) => {
        const fetchRequest = input
        carrierSignal = fetchRequest.signal
        resolveStarted()
        if (!fetchRequest.signal.aborted) {
          await new Promise<void>((resolve) => {
            fetchRequest.signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
        return Response.json({ aborted: fetchRequest.signal.aborted })
      },
    }, PEER, Number.MAX_SAFE_INTEGER)
    await started
    response.emit('close')
    await pending
    expect(carrierSignal?.aborted).toBe(true)
  })

  it.each(['write', 'backpressure'])('finishes a multipart response without further writes when the client closes during %s', async (phase) => {
    const request = Readable.from([]) as IncomingMessage
    Object.assign(request, { url: '/api/workspaceFiles/readBytes', method: 'GET', headers: {} })
    const body = new FormData()
    body.set('metadata', '{}')
    body.set('data', new Blob([new Uint8Array(16 * 1024 * 1024)]))
    let writes = 0
    let cleaningUp = false
    const response = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writeHead() { return this },
      write() {
        writes++
        if (writes === 1) {
          const close = (): void => { response.destroyed = true; response.emit('close') }
          if (phase === 'write') close()
          else queueMicrotask(close)
        }
        return cleaningUp
      },
      end() { this.writableEnded = true; return this },
    })
    let settled = false
    const pending = bridge(request, response, {
      requestBodyMode: () => 'buffered',
      fetch: async () => new Response(body),
    }, PEER).then(() => { settled = true })
    try {
      await expect.poll(() => settled).toBe(true)
      expect(writes).toBe(1)
      expect(response.listenerCount('drain')).toBe(0)
    } finally {
      // Release a regressed bridge parked after the one close event.
      cleaningUp = true
      response.emit('drain')
      await pending
    }
  })

  it('discards bytes returned after the client disconnects', async () => {
    const request = Readable.from([]) as IncomingMessage
    Object.assign(request, { url: '/api/workspaceFiles/readBytes', method: 'GET', headers: {} })
    const response = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writeHead() { return this },
      write() { throw new Error('a disconnected response must not receive bytes') },
      end() { this.writableEnded = true; return this },
    })
    const started = Promise.withResolvers<undefined>()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(value) { controller = value },
      pull() { started.resolve(undefined) },
    })
    const pending = bridge(request, response, {
      requestBodyMode: () => 'buffered',
      fetch: async () => new Response(body),
    }, PEER)
    await started.promise
    response.emit('close')
    controller.enqueue(Uint8Array.of(1))
    controller.close()
    await pending
  })

  it('streams a declared 2.19 GiB request before the body ends and bypasses the JSON buffer cap', async () => {
    const request = new Readable({ read() {} }) as IncomingMessage
    Object.assign(request, {
      url: '/api/session/uploadFileBinary?sessionId=s1',
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(Math.ceil(2.19 * 1024 ** 3)),
      },
    })
    let status: number | undefined
    const responseBytes: Uint8Array[] = []
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead(code: number) { status = code; return this },
      write(chunk: Uint8Array) { responseBytes.push(chunk); return true },
      end(this: { writableEnded: boolean }) { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    let resolveStarted!: () => void
    const started = new Promise<void>((resolve) => { resolveStarted = resolve })
    const received: Uint8Array[] = []
    const pending = bridge(request, response, {
      requestBodyMode: () => 'streaming',
      fetch: async (input) => {
        resolveStarted()
        if (input.body === null) throw new Error('streaming request lost its body')
        for await (const chunk of input.body) received.push(chunk)
        return new Response('stored')
      },
    }, PEER, 1)

    await started
    expect(received).toEqual([])
    request.push(Buffer.from([1, 2]))
    request.push(Buffer.from([3, 4]))
    request.push(null)
    await pending
    expect(status).toBe(200)
    expect(received).toEqual([Uint8Array.of(1, 2), Uint8Array.of(3, 4)])
    expect(Buffer.concat(responseBytes).toString()).toBe('stored')
  })

  it('marks an unread streaming request non-reusable without destroying the response socket', async () => {
    const destroyed: true[] = []
    const request = new Readable({ read() {} }) as IncomingMessage
    Object.assign(request, {
      url: '/api/session/uploadFileBinary',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      destroy: () => { destroyed.push(true) },
    })
    let status: number | undefined
    let headers: unknown
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead(code: number, values?: unknown) { status = code; headers = values; return this },
      write() { return true },
      end(this: { writableEnded: boolean }) { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    await bridge(request, response, {
      requestBodyMode: () => 'streaming',
      fetch: () => Promise.resolve(new Response(null, { status: 415 })),
    }, PEER, 1)
    expect(status).toBe(415)
    expect(headers).toMatchObject({ connection: 'close' })
    expect(destroyed).toEqual([])
  })

  it('forwards GET and HEAD on a streaming route without attaching a request body', async () => {
    for (const method of ['GET', 'HEAD', 'get'] as const) {
      const destroyed: true[] = []
      const request = Readable.from([]) as IncomingMessage
      Object.assign(request, {
        url: '/api/session.export?sessionId=s1',
        method,
        headers: {},
        destroy: () => { destroyed.push(true) },
      })
      let status: number | undefined
      let headers: Record<string, string> | undefined
      const responseBytes: Uint8Array[] = []
      const response = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        writeHead(code: number, values?: Record<string, string>) { status = code; headers = values; return this },
        write(chunk: Uint8Array) { responseBytes.push(chunk); return true },
        end() { this.writableEnded = true; return this },
      })

      await bridge(request, response, {
        requestBodyMode: () => 'streaming',
        fetch: async (input) => {
          expect(input.method).toBe(method.toUpperCase())
          expect(input.body).toBeNull()
          return new Response(method.toUpperCase() === 'HEAD' ? null : 'ok')
        },
      }, PEER)
      expect(status).toBe(200)
      expect(headers?.connection).toBeUndefined()
      expect(destroyed).toEqual([])
      if (method.toUpperCase() === 'GET') expect(Buffer.concat(responseBytes).toString()).toBe('ok')
    }
  })
})
