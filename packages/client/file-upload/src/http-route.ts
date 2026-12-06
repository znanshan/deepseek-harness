/** Authenticated raw-byte upload route registered on the Connection fetch registry. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { FileUploads } from './index.ts'
import type { FileUploadValue, ImageUploadValue } from './types.ts'

type FileUploadHttpResult =
  | { readonly ok: true; readonly value: FileUploadValue | ImageUploadValue }
  | {
    readonly ok: false
    readonly error: { readonly code: string; readonly message: string; readonly details: object }
  }

export interface RawUploadRequest {
  readonly sessionId: SessionId
  readonly data: AsyncIterable<Uint8Array>
  readonly signal?: AbortSignal
  readonly name?: string
  readonly mediaType?: string
}

async function readUntilAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const canceled = Promise.withResolvers<never>()
  const abort = (): void => canceled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    return await Promise.race([reader.read(), canceled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/**
 * Handle one authenticated raw-byte upload. A `mediaType` query parameter
 * stages the body as a prompt image; without it the body is stored verbatim.
 * @param service - Host upload service receiving streamed bytes.
 * @param request - authenticated HTTP request from Connection.
 * @param restricted - optional non-owner effect owner and its combined lifetime.
 * @returns JSON result using HTTP status 200 after request validation.
 */
export async function handleFileUploadHttp(
  service: FileUploads, request: Request,
  restricted?: { readonly signal: AbortSignal; readonly upload: (upload: RawUploadRequest) => Promise<FileUploadValue | ImageUploadValue> },
): Promise<Response> {
  const forbidden = (): Response => new Response('forbidden', { status: 403 })
  if (request.method !== 'POST') {
    return restricted === undefined ? new Response(null, { status: 405, headers: { allow: 'POST' } }) : forbidden()
  }
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/octet-stream') {
    return restricted === undefined ? new Response('content type must be application/octet-stream', { status: 415 }) : forbidden()
  }
  const url = new URL(request.url)
  const sessionId = url.searchParams.get('sessionId')
  if (sessionId === null || sessionId === '') {
    return restricted === undefined ? new Response('sessionId is required', { status: 400 }) : forbidden()
  }
  const name = url.searchParams.get('name') ?? undefined
  const imageMediaType = url.searchParams.get('mediaType') ?? undefined
  if (restricted !== undefined && (sessionId.trim() === '' ||
    [...url.searchParams.keys()].some(key => !['sessionId', 'name', 'mediaType'].includes(key)
      || url.searchParams.getAll(key).length !== 1))) return forbidden()
  const upload = {
    sessionId: brandString<SessionId>(sessionId),
    data: requestBodyChunks(request.body, restricted?.signal),
    signal: restricted?.signal ?? request.signal,
    ...(name === undefined ? {} : { name }),
  }
  let result: FileUploadHttpResult
  try {
    result = {
      ok: true,
      value: restricted !== undefined
        ? await restricted.upload({ ...upload, ...(imageMediaType === undefined ? {} : { mediaType: imageMediaType }) })
        : imageMediaType === undefined
          ? await service.uploadStream(upload)
          : await service.uploadImageStream({ ...upload, mediaType: imageMediaType }),
    }
  } catch (error) {
    const failure = remoteErrorOf(error)
    if (restricted !== undefined && (restricted.signal.aborted || failure?.code === 'remote-access/denied')) return forbidden()
    result = {
      ok: false,
      error: failure !== undefined
        ? { code: failure.code, message: failure.message, details: failure.details }
        : {
          code: 'gateway/internal',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        },
    }
  }
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function* requestBodyChunks(body: ReadableStream<Uint8Array> | null, signal?: AbortSignal): AsyncIterable<Uint8Array> {
  if (body === null) return
  const reader = body.getReader()
  try {
    while (true) {
      signal?.throwIfAborted()
      const chunk = signal === undefined ? await reader.read() : await readUntilAbort(reader, signal)
      if (chunk.done) return
      yield chunk.value
    }
  } finally {
    reader.releaseLock()
  }
}
