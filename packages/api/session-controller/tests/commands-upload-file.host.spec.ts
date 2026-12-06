import { AgentModel, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Context, FiberState } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, createInboxStub, createLiveSession, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent, InboxTarget } from '@deepseek-ai/dsh-agent'
import AttachmentStore from '@deepseek-ai/dsh-attachment'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  FileAttachmentRef, ImageAttachmentLimits, ImageAttachmentRef, SaveFileAttachment, SaveFileStreamAttachment,
  SaveImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource, UserMessage } from '@deepseek-ai/dsh-llm'
import { type Session, type SessionId, SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createScope } from '@deepseek-ai/dsh-scope'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/types'
import type { PeerId, PeerScope, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import type { SessionRequestId } from '../src/types.ts'

const SESSION = brandString<SessionId>('upload-session')
const IMAGE_LIMITS: ImageAttachmentLimits = {
  maxImageBytes: 4,
  maxImagesPerMessage: 2,
  maxMessageImageBytes: 8,
  maxImagePixels: 64,
  maxImageDimension: 8,
  mediaTypes: ['image/png'],
}
const STAGED_IMAGE: ImageAttachmentRef = {
  attachmentId: brandString<AttachmentId>(`sha256:${'12'.repeat(32)}`),
  mediaType: 'image/png',
  bytes: 3,
  width: 1,
  height: 1,
  name: 'shot.png',
}

async function* chunks(...parts: readonly number[][]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield Uint8Array.from(part)
}

async function uploadHarness(
  origin?: 'subagent',
  imageLimits: ImageAttachmentLimits = IMAGE_LIMITS,
  seed?: readonly SessionEvent[],
): Promise<{
  ctx: Context
  controller: SessionCommandController
  uploads: FileUploads
  agent: Agent
  followup: ReturnType<typeof vi.fn>
  saveFile: ReturnType<typeof vi.fn>
  saveFileStream: ReturnType<typeof vi.fn>
  saveImages: ReturnType<typeof vi.fn>
  resolveModelInfo: ReturnType<typeof vi.fn>
  disposeAgent: () => Promise<void>
  detachSession: () => void
  uploadRoute: (request: Request) => Promise<Response>
  restrictedUpload: (request: Request, peer: PeerScope, signal: AbortSignal) => Promise<Response>
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(CommandRuntime)
  const data = await ctx.sessionData.create(SESSION, { cwd: '/workspace', ...(origin === undefined ? {} : { origin }), ...(seed === undefined ? {} : { isSeeded: true }) },
    seed === undefined ? {} : { seed, inheritedEventCount: SessionLogOffset(seed.length) })
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  const detachSession = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  onTestFinished(async () => { detachSession(); await data.close() })
  const inbox = createInboxStub()
  const accept = (target: InboxTarget, message: UserMessage): void => {
    const pending = target === 'next-turn' ? inbox.nextTurn : inbox.nextStep
    session.append('agent/inbox/spliced', { target, start: pending.length, inserted: [message] })
    inbox.append(target, message)
  }
  const followup = vi.fn((message: UserMessage) => { accept('next-turn', message) })
  const options = { provider: 'fixture', model: 'fixture-model' }
  const projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const agent = {
    id: session.id,
    options,
    whenIdle: vi.fn(() => Promise.resolve()),
    runMaintenance: async () => { throw new Error('unexpected maintenance') },
    send: vi.fn(),
    inject: vi.fn(),
    session,
    model: new AgentModel(() => projection.stateOf(session), session, options),
    inbox,
    status: 'idle',
    ctx,
    steer: vi.fn((message: UserMessage) => { accept('next-step', message) }),
    followup,
    cancel: vi.fn(),
  } satisfies Agent
  agent.ctx = createScope(ctx, agent).ctx
  const disposeAgent = await ctx.agents.register(agent)
  const saveFile = vi.fn((input: SaveFileAttachment): Promise<FileAttachmentRef> => Promise.resolve({
    attachmentId: brandString<AttachmentId>(`sha256:${'cd'.repeat(32)}`),
    name: input.name ?? 'file',
    bytes: input.data.byteLength,
  }))
  const saveFileStream = vi.fn(async (input: SaveFileStreamAttachment): Promise<FileAttachmentRef> => {
    let bytes = 0
    for await (const chunk of input.data) bytes += chunk.byteLength
    return {
      attachmentId: brandString<AttachmentId>(`sha256:${'ef'.repeat(32)}`),
      name: input.name ?? 'file',
      bytes,
    }
  })
  const saveImages = vi.fn((_inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]> =>
    Promise.reject(new Error('fixture did not expect image persistence')))
  ctx.provide('attachments', Object.setPrototypeOf(
    { saveFile, saveFileStream, saveImages, imageLimits },
    AttachmentStore.prototype,
  ) as never)
  let uploadRoute: ((request: Request) => Promise<Response>) | undefined
  let restrictedUpload: ((request: Request, peer: PeerScope, signal: AbortSignal) => Promise<Response>) | undefined
  ctx.provide('connection', {
    fetch: {
      register: (route: {
        readonly fetch: (request: Request) => Promise<Response>
        readonly fetchRestricted?: typeof restrictedUpload
      }) => {
        uploadRoute = route.fetch
        restrictedUpload = route.fetchRestricted
        return () => {}
      },
    },
  } as never)
  const resolveModelInfo = vi.fn((): Promise<{
    readonly provider: string
    readonly id: string
    readonly name: string
    readonly inputModalities?: readonly string[]
  }> => Promise.resolve({ provider: 'fixture', id: 'fixture-model', name: 'Fixture' }))
  ctx.provide('llm', {
    listModels: async () => [{ id: 'fixture-model', name: 'Model' }],
    listProviders: () => [{ id: 'fixture', name: 'Fixture' }],
    resolveModelInfo,
  } as never)
  const agents = new ApiSessionAgentController(ctx)
  vi.spyOn(agents, 'resolveAgent').mockResolvedValue({ agent })
  const uploads = new FileUploads(ctx)
  if (uploadRoute === undefined) throw new Error('file upload route was not registered')
  return {
    ctx,
    controller: new SessionCommandController(ctx, agents, '/workspace'),
    uploads,
    agent,
    followup,
    saveFile,
    saveFileStream,
    saveImages,
    resolveModelInfo,
    disposeAgent,
    detachSession,
    uploadRoute,
    restrictedUpload: restrictedUpload!,
  }
}

/** The owner source `SessionController.prompt()` builds for {@link promptRequest}. */
const USER_SOURCE: MessageSource = { kind: 'user', rpcId: 'req-1' as SessionRequestId }

function promptRequest(content: Parameters<SessionCommandController['prompt']>[0]['content']) {
  return {
    requestId: 'req-1' as SessionRequestId,
    sessionId: SESSION,
    mode: 'queue' as const,
    content,
  }
}

describe('Session file uploads', () => {
  it('requires raw-specific qualification and binds streamed file and image receipts to the exact Peer', async () => {
    const { ctx, agent, uploads, restrictedUpload, saveFileStream, saveImages, disposeAgent } = await uploadHarness()
    new RemoteAccessService(ctx)
    const principal: Principal = { kind: 'test-guest', guest: 'raw-uploader' }
    const signal = new AbortController().signal
    const peer: PeerScope = { id: 'raw-peer' as PeerId, ctx, principal, interactions: 'answer', signal, dispose: async () => {} }
    let permitted = false
    const seen: string[] = []
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'fixture:upload', resource: 'session', actions: ['fileUploads/upload'] },
        resource: { kind: 'session', id: agent.id },
      }],
      qualifyCall: async call => permitted && call.args?.agentId === agent.id && call.args?.stream !== undefined
        ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' },
      qualifyObserved: (call, effect) => {
        const cut = effect as { kind: string; session: Session }
        seen.push(cut.kind)
        return permitted && call.args?.stream !== undefined && cut.session === agent.session
          && ['file-upload-storage', 'file-upload-receipt'].includes(cut.kind)
          ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const invoke = (mediaType?: string) => restrictedUpload(new Request(
      'http://host/api/session/uploadFileBinary?sessionId=' + agent.id + '&name=shot.png'
      + (mediaType === undefined ? '' : '&mediaType=' + mediaType),
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Blob([Uint8Array.of(1,2,3)]) },
    ), peer, signal)
    expect((await invoke()).status).toBe(403)
    expect(saveFileStream).not.toHaveBeenCalled()
    permitted = true
    const file = await (await invoke()).json() as { ok: boolean; value: { receiptId: FileUploadReceiptId; file: FileAttachmentRef } }
    expect(file.ok).toBe(true)
    expect(file.value.file.bytes).toBe(3)
    expect(uploads.resolve(agent, file.value.receiptId, principal)).toEqual({ type: 'file', attachment: file.value.file })
    expect(uploads.resolve(agent, file.value.receiptId)).toBeUndefined()
    saveImages.mockResolvedValueOnce([STAGED_IMAGE])
    const image = await (await invoke('image/png')).json() as { ok: boolean; value: { receiptId: FileUploadReceiptId; image: ImageAttachmentRef } }
    expect(image.ok).toBe(true)
    expect(uploads.resolve(agent, image.value.receiptId, principal)).toEqual({ type: 'image', attachment: STAGED_IMAGE, encodedBytes: 3 })
    expect(uploads.resolve(agent, image.value.receiptId)).toBeUndefined()
    const save = saveFileStream.getMockImplementation() as (input: SaveFileStreamAttachment) => Promise<FileAttachmentRef>
    saveFileStream.mockImplementationOnce(async (input) => {
      const result = await save(input)
      permitted = false
      return result
    })
    expect((await invoke()).status).toBe(403)
    expect(seen).toContain('file-upload-receipt')
    permitted = true
    await disposeAgent()
    expect((await invoke()).status).toBe(403)
    expect(saveFileStream).toHaveBeenCalledTimes(2)
  })

  it.each(['none', 'zstd'] as const)('reconciles a cold original %s input without activating or replaying it', async (compression) => {
    const { ctx, controller, agent, followup, disposeAgent, detachSession } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-cold-reconcile-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'original only' }]), durability: 'required' as const }
      const result = await controller.prompt(request, USER_SOURCE)
      await writer.close()
      await disposeAgent()
      detachSession()
      expect(ctx.sessions.get(agent.id)).toBeUndefined()
      const before = await ctx.sessionPersistence.stat(agent.id)
      const open = vi.spyOn(ctx.sessionPersistence, 'open')
      const reconcile = { sessionId: request.sessionId, requestId: request.requestId,
        mode: 'reconcile' as const, requestProof: result.durable!.requestProof }
      const qualify = vi.fn(() => true)
      await expect(controller.reconcilePrompt(reconcile, USER_SOURCE, () => false))
        .rejects.toMatchObject({ code: 'remote-access/denied' })
      expect(await ctx.sessionPersistence.stat(agent.id)).toEqual(before)
      await expect(controller.reconcilePrompt({ ...reconcile, requestProof: 'v1:' + 'a'.repeat(64) }, USER_SOURCE, qualify))
        .rejects.toMatchObject({ code: 'session/request-unknown' })
      const unknownId = 'not-original' as SessionRequestId
      await expect(controller.reconcilePrompt({ ...reconcile, requestId: unknownId }, { ...USER_SOURCE, rpcId: unknownId }, qualify))
        .rejects.toMatchObject({ code: 'session/request-unknown' })
      expect(qualify).not.toHaveBeenCalled()
      expect(await controller.reconcilePrompt(reconcile, USER_SOURCE, qualify)).toEqual(result)
      expect(qualify).toHaveBeenCalled()
      expect(ctx.sessions.get(agent.id)).toBeUndefined()
      expect(ctx.agents.get(agent.id)).toBeUndefined()
      expect(followup).toHaveBeenCalledOnce()
      expect(await ctx.sessionPersistence.stat(agent.id)).toEqual(before)
      expect(open).toHaveBeenCalledWith(agent.id, 'write', expect.objectContaining({ expectedCurrentRevision: before!.revision }))
      expect(open.mock.calls.every(([, access, options]) => access === 'write' && options?.expectedCurrentRevision === before!.revision)).toBe(true)
      open.mockRestore()
    } finally {
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('only admits a scoped upload receipt for its issuing principal', async () => {
    const { ctx, controller, uploads, agent, followup } = await uploadHarness()
    new RemoteAccessService(ctx)
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'fixture:upload', resource: 'session', actions: ['fileUploads/upload'] },
        resource: { kind: 'session', id: agent.id },
      }],
    })
    const principal: Principal = { kind: 'test-guest', guest: 'uploader' }
    const other: Principal = { kind: 'test-guest', guest: 'other' }
    const signal = new AbortController().signal
    const invocation: RemoteInvocation = {
      request: { namespace: 'fileUploads', method: 'upload', args: {} },
      service: 'fileUploads',
      peer: { id: 'upload-peer' as PeerId, ctx, principal, interactions: 'answer', signal, dispose: async () => {} },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    const receipt = await ctx.extend({ invocation }).fileUploads.upload(agent, { data: 'AAAA' }, signal)
    const request = promptRequest([{ type: 'file', receiptId: receipt.receiptId }])
    const ownerReceipt = await uploads.upload(agent, { data: 'AQID' }, signal)
    const handler = vi.fn(() => ({ kind: 'success' as const }))
    ctx.commands.register({ name: 'inspect-fixture', description: 'Inspect fixture', input: { hint: 'fixture', attachments: true }, handler })
    const execute = (who: Principal, receiptId: FileUploadReceiptId) =>
      ctx.extend({ invocation: { ...invocation, service: 'commands',
        request: { namespace: 'commands', method: 'execute', args: {} },
        peer: { ...invocation.peer, principal: who } } }).commands.execute(
        agent, '/inspect-fixture', [{ type: 'file', receiptId }], signal)
    await expect(execute(other, ownerReceipt.receiptId)).resolves.toMatchObject({ result: { kind: 'error' } })
    await expect(execute(other, receipt.receiptId)).resolves.toMatchObject({ result: { kind: 'error' } })
    expect(handler).not.toHaveBeenCalled()
    await expect(execute(principal, receipt.receiptId)).resolves.toMatchObject({ result: { kind: 'success' } })
    expect(handler).toHaveBeenCalledOnce()
    expect(uploads.resolve(agent, receipt.receiptId)).toBeUndefined()
    expect(uploads.resolve(agent, receipt.receiptId, other)).toBeUndefined()
    expect(() => uploads.bindPrompt(agent, [receipt.receiptId], 'wrong', other))
      .toThrow(expect.objectContaining({ code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' } }))
    const before = agent.session.snapshotEvents()
    for (const source of [USER_SOURCE, { ...USER_SOURCE, principal: other } as MessageSource]) {
      await expect(controller.prompt(request, source)).rejects.toMatchObject({
        code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' },
      })
    }
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(followup).not.toHaveBeenCalled()
    await expect(controller.prompt(request, { ...USER_SOURCE, principal: { ...principal } } as MessageSource))
      .resolves.toEqual({ accepted: true })
    expect(followup).toHaveBeenCalledOnce()
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'unrelated occurrence' }],
      source: { ...USER_SOURCE, principal: other } as MessageSource,
    }), { surfaceOp: 'append' })
    expect(uploads.resolve(agent, receipt.receiptId, principal)).toEqual({ type: 'file', attachment: receipt.file })
    agent.session.append('user/message', followup.mock.calls[0]![0] as UserMessage, { surfaceOp: 'append' })
    expect(uploads.resolve(agent, receipt.receiptId, principal)).toBeUndefined()
  })

  it('rechecks an independently qualified encoded upload before storage and receipt publication', async () => {
    const { ctx, agent, uploads, saveFile } = await uploadHarness()
    new RemoteAccessService(ctx)
    const principal: Principal = { kind: 'test-guest', guest: 'qualified-uploader' }
    const signal = new AbortController().signal
    const request = { data: 'AQID', name: 'fixture.txt' }
    const invocation: RemoteInvocation = {
      request: { namespace: 'fileUploads', method: 'upload', args: { agentId: agent.id, request } },
      service: 'fileUploads',
      peer: { id: 'upload-peer' as PeerId, ctx, principal, interactions: 'answer', signal, dispose: async () => {} },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    let permitted = false
    const seen: string[] = []
    const dispose = ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'fixture:upload', resource: 'session', actions: ['fileUploads/upload'] },
        resource: { kind: 'session', id: agent.id },
      }],
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: (call, effect) => {
        const cut = effect as { kind: string; session: Session }
        seen.push(cut.kind)
        return permitted && call.args?.agentId === agent.id && cut.session === agent.session
          && ['file-upload-storage', 'file-upload-receipt'].includes(cut.kind)
          ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const upload = () => ctx.extend({ invocation }).fileUploads.upload(agent, request, signal)
    const before = agent.session.snapshotEvents()
    await expect(upload()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(saveFile).not.toHaveBeenCalled()
    permitted = true
    const save = saveFile.getMockImplementation() as (input: SaveFileAttachment) => Promise<FileAttachmentRef>
    saveFile.mockImplementationOnce(async (input) => {
      const file = await save(input)
      permitted = false
      return file
    })
    await expect(upload()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(seen).toContain('file-upload-receipt')
    expect(agent.session.snapshotEvents()).toEqual(before)
    permitted = true
    const receipt = await upload()
    expect(uploads.resolve(agent, receipt.receiptId, principal)).toEqual({ type: 'file', attachment: receipt.file })
    expect(uploads.resolve(agent, receipt.receiptId)).toBeUndefined()
    await dispose()
    await expect(upload()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(saveFile).toHaveBeenCalledTimes(2)
    const bindings = () => [{
      role: { name: 'fixture:upload', resource: 'session' as const, actions: ['fileUploads/upload' as const] },
      resource: { kind: 'session' as const, id: agent.id },
    }]
    const releasePlain = ctx.remoteAccess.registerPolicy('test-guest', { bindings })
    saveFile.mockImplementationOnce(async (input) => {
      const file = await save(input)
      await releasePlain()
      ctx.remoteAccess.registerPolicy('test-guest', {
        bindings,
        qualifyCall: async () => ({ kind: 'deny', reason: 'no-allow' }),
        qualifyObserved: () => ({ kind: 'deny', reason: 'no-allow' }),
      })
      return file
    })
    await expect(upload()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(saveFile).toHaveBeenCalledTimes(3)
  })

  it('requires distinct observed admission to consume a staged attachment in a qualified prompt', async () => {
    const { ctx, controller, uploads, agent, followup } = await uploadHarness()
    new RemoteAccessService(ctx)
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'fixture:upload', resource: 'session', actions: ['fileUploads/upload'] },
        resource: { kind: 'session', id: agent.id },
      }],
    })
    const principal: Principal = { kind: 'test-guest', guest: 'qualified-uploader' }
    const foreign: Principal = { kind: 'test-guest', guest: 'foreign-uploader' }
    const signal = new AbortController().signal
    const invocation: RemoteInvocation = {
      request: { namespace: 'fileUploads', method: 'upload', args: {} },
      service: 'fileUploads',
      peer: { id: 'upload-peer' as PeerId, ctx, principal, interactions: 'answer', signal, dispose: async () => {} },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    const staged = await ctx.extend({ invocation }).fileUploads.upload(agent, { data: 'AQID' }, signal)
    const owner = await uploads.upload(agent, { data: 'AAAA' }, signal)
    const request = promptRequest([{ type: 'file', receiptId: staged.receiptId }])
    const source: MessageSource = { ...USER_SOURCE, principal }
    const before = agent.session.snapshotEvents()
    const observed = (kind: string) => (effect: unknown) => typeof effect === 'object' && effect !== null
      && 'kind' in effect && effect.kind === kind && 'session' in effect && effect.session === agent.session
    const textOnly = observed('session-prompt')
    const attachmentOnly = observed('session-prompt-attachments')
    await expect(controller.prompt(request, source, textOnly)).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(controller.prompt(promptRequest([{ type: 'file', receiptId: owner.receiptId }]), USER_SOURCE, attachmentOnly))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(controller.prompt(request, { ...USER_SOURCE, principal: foreign }, attachmentOnly))
      .rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' } })
    await expect(controller.prompt(promptRequest([{ type: 'file', receiptId: owner.receiptId }]), source, attachmentOnly))
      .rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' } })
    await expect(controller.prompt(promptRequest([{ type: 'image', mediaType: 'image/png', data: 'AAAA' }]), source, attachmentOnly))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(controller.prompt({ ...request, mode: 'steer' }, source, attachmentOnly))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    const admitContent = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let permitted = true
    const admit = vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
      entered.resolve(undefined)
      await release.promise
      return admitContent(content)
    })
    try {
      const pending = controller.prompt(request, source, effect => permitted && attachmentOnly(effect))
      const rejected = expect(pending).rejects.toMatchObject({ code: 'remote-access/denied' })
      await entered.promise
      permitted = false
      release.resolve(undefined)
      await rejected
    } finally {
      release.resolve(undefined)
      admit.mockRestore()
    }
    expect(uploads.resolve(agent, staged.receiptId, principal)).toEqual({ type: 'file', attachment: staged.file })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(followup).not.toHaveBeenCalled()
    await expect(controller.prompt(request, source, attachmentOnly)).resolves.toEqual({ accepted: true })
    expect(followup).toHaveBeenCalledOnce()
    const delivered = agent.inbox.nextTurn[0]!
    expect(delivered.content).toEqual([{ type: 'file', attachment: staged.file }])
    expect(delivered.source).toMatchObject({ principal, rpcId: request.requestId })
    agent.session.append('user/message', delivered, { surfaceOp: 'append' })
    expect(uploads.resolve(agent, staged.receiptId, principal)).toBeUndefined()
  })

  it.each(['none', 'zstd'] as const)('returns a durable first-insertion receipt only after the exact %s writer barrier', async (compression) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-durable-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'durable once' }]), durability: 'required' as const }
      const result = await controller.prompt(request, USER_SOURCE)
      const first = agent.inbox.nextTurn[0]!
      expect(result).toEqual({ accepted: true, durable: {
        messageId: first.id, seq: 0, requestProof: expect.stringMatching(/^v1:[a-f0-9]{64}$/),
      } })
      expect(result.durable?.requestProof).toBe('requestProof' in first.source ? first.source.requestProof : undefined)
      await using reader = await ctx.sessionPersistence.open(agent.id, 'read')
      expect((await reader.read(0, 1)).events).toEqual(agent.session.snapshotEvents().slice(0, 1))
      expect(await controller.prompt(request, USER_SOURCE)).toEqual(result)
      const reconcile = { sessionId: request.sessionId, requestId: request.requestId,
        mode: 'reconcile' as const, requestProof: result.durable!.requestProof }
      const qualify = vi.fn(() => true)
      expect(await controller.reconcilePrompt(reconcile, USER_SOURCE, qualify)).toEqual(result)
      expect(qualify).toHaveBeenCalledWith({ kind: 'session-prompt-reconcile', session: agent.session })
      await expect(controller.reconcilePrompt(reconcile, USER_SOURCE, () => false))
        .rejects.toMatchObject({ code: 'remote-access/denied' })
      await expect(controller.reconcilePrompt({ ...reconcile, requestProof: 'v1:' + 'a'.repeat(64) }, USER_SOURCE, qualify))
        .rejects.toMatchObject({ code: 'session/request-conflict' })
      const missing = { ...reconcile, requestId: 'missing' as SessionRequestId }
      await expect(controller.reconcilePrompt(missing, { ...USER_SOURCE, rpcId: missing.requestId }, qualify))
        .rejects.toMatchObject({ code: 'session/request-unknown' })
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['none', 'zstd'] as const)('confirms the original %s receipt while new live events arrive during physical readback', async (compression) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-routed-readback-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    // Inject ordinary live events at the actual physical read boundary, not
    // fake revisions or delayed model execution.
    const backend = ctx.sessionPersistence
    if (!(backend instanceof JsonlSessionPersistence.JsonlSessionPersistence)) throw new Error('expected JSONL provider')
    const read = backend.readStoredLog.bind(backend)
    let appended = 0
    const contention = vi.spyOn(backend, 'readStoredLog').mockImplementation(async (...args) => {
      const result = await read(...args)
      if (appended < 8) {
        agent.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'ordinary concurrent event' }],
          source: { kind: 'user', rpcId: `routed-append-${++appended}` as SessionRequestId },
        }), { surfaceOp: 'append' })
      }
      return result
    })
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'durable once' }]), durability: 'required' as const }
      const result = await controller.prompt(request, USER_SOURCE)
      expect(result).toEqual({ accepted: true, durable: {
        messageId: agent.inbox.nextTurn[0]!.id, seq: 0, requestProof: expect.stringMatching(/^v1:[a-f0-9]{64}$/),
      } })
      expect(appended).toBeGreaterThan(0)
      expect(followup).toHaveBeenCalledOnce()
      contention.mockRestore()
      await ctx.sessions.flush(agent.session)
      await using reader = await ctx.sessionPersistence.open(agent.id, 'read')
      expect((await reader.read()).events).toEqual(agent.session.snapshotEvents())
    } finally {
      contention.mockRestore()
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['none', 'zstd'] as const)('refuses a %s physical generation substitution during routed readback', async (compression) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-routed-replaced-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    const backend = ctx.sessionPersistence
    if (!(backend instanceof JsonlSessionPersistence.JsonlSessionPersistence)) throw new Error('expected JSONL provider')
    const read = backend.readStoredLog.bind(backend)
    let substituted: string | undefined
    const replacement = vi.spyOn(backend, 'readStoredLog').mockImplementationOnce(async (...args) => {
      const stored = await read(...args)
      const path = args[0]
      const bytes = await readFile(path)
      await rename(path, path + '.displaced')
      await writeFile(path, bytes)
      substituted = path
      return stored
    })
    const fallback = vi.spyOn(ctx.sessionPersistence, 'stat')
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'durable once' }]), durability: 'required' as const }
      await expect(controller.prompt(request, USER_SOURCE)).rejects.toMatchObject({ code: 'session/request-unknown' })
      expect(substituted).toBeDefined()
      expect(await readFile(substituted!)).toEqual(await readFile(substituted! + '.displaced'))
      expect(fallback).not.toHaveBeenCalled()
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      replacement.mockRestore()
      fallback.mockRestore()
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['none', 'revoked'], ['zstd', 'revoked'], ['none', 'aborted'], ['zstd', 'aborted'],
  ] as const)('keeps the original %s acceptance UNKNOWN when routed readback is %s', async (compression, scenario) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-routed-withdrawn-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    const backend = ctx.sessionPersistence
    if (!(backend instanceof JsonlSessionPersistence.JsonlSessionPersistence)) throw new Error('expected JSONL provider')
    const read = backend.readStoredLog.bind(backend)
    let permitted = true
    const abort = new AbortController()
    const withdrawal = vi.spyOn(backend, 'readStoredLog').mockImplementationOnce(async (...args) => {
      const stored = await read(...args)
      if (scenario === 'revoked') permitted = false
      else abort.abort()
      return stored
    })
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'durable once' }]), durability: 'required' as const }
      await expect(controller.prompt(request, USER_SOURCE, () => permitted, abort.signal))
        .rejects.toMatchObject({ code: 'session/request-unknown' })
      expect(withdrawal).toHaveBeenCalledOnce()
      expect(followup).toHaveBeenCalledOnce()
      const message = agent.inbox.nextTurn[0]!
      const source = message.source
      if (!('requestProof' in source) || source.requestProof === undefined) throw new Error('missing original proof')
      permitted = true
      await expect(controller.reconcilePrompt({
        sessionId: agent.id, requestId: request.requestId, mode: 'reconcile', requestProof: source.requestProof,
      }, USER_SOURCE, () => permitted)).resolves.toEqual({
        accepted: true, durable: { messageId: message.id, seq: 0, requestProof: source.requestProof },
      })
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      withdrawal.mockRestore()
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['none', 1], ['zstd', 1], ['none', 2], ['zstd', 2],
  ] as const)('confirms an original receipt via fallback across %s log append windows (%d)', async (compression, windows) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-durable-append-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const unsupported = vi.spyOn(ctx.sessionPersistence, 'confirmRoutedEvent').mockResolvedValue(undefined)
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    const stat = ctx.sessionPersistence.stat.bind(ctx.sessionPersistence)
    let appended = 0
    let observations = 0
    const snapshot = vi.spyOn(ctx.sessionPersistence, 'stat').mockImplementation(async (id, options) => {
      const before = await stat(id, options)
      if (observations++ % 2 !== 0 || appended >= windows) return before
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'concurrent ordinary append' }],
        source: { kind: 'user', rpcId: `req-concurrent-${++appended}` as SessionRequestId },
      }), { surfaceOp: 'append' })
      await ctx.sessions.flush(agent.session)
      expect((await stat(id, options))?.revision).not.toBe(before?.revision)
      return before
    })
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'durable once' }]), durability: 'required' as const }
      const result = await controller.prompt(request, USER_SOURCE)
      expect(result).toEqual({ accepted: true, durable: {
        messageId: agent.inbox.nextTurn[0]!.id, seq: 0, requestProof: expect.stringMatching(/^v1:[a-f0-9]{64}$/),
      } })
      expect(followup).toHaveBeenCalledOnce()
      expect(appended).toBe(windows)
      await using reader = await ctx.sessionPersistence.open(agent.id, 'read')
      expect((await reader.read(0, windows + 1)).events).toEqual(agent.session.snapshotEvents().slice(0, windows + 1))
    } finally {
      snapshot.mockRestore()
      unsupported.mockRestore()
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['none', 'zstd'] as const)('keeps UNKNOWN when %s fallback confirmation never reaches a stable revision', async (compression) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-durable-churn-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const unsupported = vi.spyOn(ctx.sessionPersistence, 'confirmRoutedEvent').mockResolvedValue(undefined)
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    const stat = ctx.sessionPersistence.stat.bind(ctx.sessionPersistence)
    let appended = 0
    const snapshot = vi.spyOn(ctx.sessionPersistence, 'stat').mockImplementation(async (id, options) => {
      const before = await stat(id, options)
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'concurrent ordinary append' }],
        source: { kind: 'user', rpcId: `req-churn-${++appended}` as SessionRequestId },
      }), { surfaceOp: 'append' })
      await ctx.sessions.flush(agent.session)
      return before
    })
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'durable once' }]), durability: 'required' as const }
      await expect(controller.prompt(request, USER_SOURCE)).rejects.toMatchObject({ code: 'session/request-unknown' })
      expect(appended).toBe(6)
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      snapshot.mockRestore()
      unsupported.mockRestore()
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['none', 'zstd'] as const)('refuses a %s generation substitution during fallback even after a live append', async (compression) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-durable-generation-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const unsupported = vi.spyOn(ctx.sessionPersistence, 'confirmRoutedEvent').mockResolvedValue(undefined)
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    const stat = ctx.sessionPersistence.stat.bind(ctx.sessionPersistence)
    let substituted: string | undefined
    const snapshot = vi.spyOn(ctx.sessionPersistence, 'stat')
      .mockImplementationOnce(stat)
      .mockImplementationOnce(async (id, options) => {
        agent.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'concurrent ordinary append' }],
          source: { kind: 'user', rpcId: 'req-concurrent' as SessionRequestId },
        }), { surfaceOp: 'append' })
        await ctx.sessions.flush(agent.session)
        const before = await stat(id, options)
        if (before?.location?.kind !== 'jsonl') throw new Error('missing materialized JSONL fixture')
        const path = before.location.path
        const bytes = await readFile(path)
        await rename(path, path + '.displaced')
        await writeFile(path, bytes)
        substituted = path
        return stat(id, options)
      })
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'durable once' }]), durability: 'required' as const }
      await expect(controller.prompt(request, USER_SOURCE)).rejects.toMatchObject({ code: 'session/request-unknown' })
      expect(substituted).toBeDefined()
      expect(await readFile(substituted!)).toEqual(await readFile(substituted! + '.displaced'))
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      snapshot.mockRestore()
      unsupported.mockRestore()
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses a required durable receipt without storage before admitting input', async () => {
    const { controller, followup } = await uploadHarness()
    const request = { ...promptRequest([{ type: 'text', text: 'durable only' }]), durability: 'required' as const }
    await expect(controller.prompt(request, USER_SOURCE)).rejects.toMatchObject({ code: 'session/request-unknown' })
    expect(followup).not.toHaveBeenCalled()
  })

  it('reports UNKNOWN after live acceptance when the routed persistence barrier fails', async () => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const root = await mkdtemp(join(tmpdir(), 'prompt-durable-failure-'))
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const writer = await ctx.sessionPersistence.create(agent.session.header)
    const flush = vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(new Error('injected checkpoint failure'))
    try {
      const request = { ...promptRequest([{ type: 'text', text: 'maybe accepted' }]), durability: 'required' as const }
      await expect(controller.prompt(request, USER_SOURCE)).rejects.toMatchObject({ code: 'session/request-unknown' })
      expect(agent.inbox.nextTurn).toHaveLength(1)
      expect(followup).toHaveBeenCalledOnce()
      flush.mockRestore()
      await expect(controller.prompt(request, USER_SOURCE)).resolves.toMatchObject({
        accepted: true, durable: { messageId: agent.inbox.nextTurn[0]!.id },
      })
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      flush.mockRestore()
      await writer.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('registers an HTTP route bound to the upload service', async () => {
    const { uploadRoute } = await uploadHarness()
    await expect(uploadRoute(new Request('http://host/upload')))
      .resolves.toMatchObject({ status: 405 })
  })

  it('stages one verbatim upload and preserves its order with an admitted image', async () => {
    const { ctx, controller, uploads, agent, followup, saveFile, saveImages } = await uploadHarness()
    const receipt = await uploads.upload(agent, { data: 'AAAA', name: 'notes.pdf' }, new AbortController().signal)
    expect(saveFile).toHaveBeenCalledTimes(1)
    expect(receipt.file.name).toBe('notes.pdf')
    expect(receipt.file.bytes).toBe(3)
    expect(uploads.resolve(agent, receipt.receiptId)).toEqual({ type: 'file', attachment: receipt.file })
    expect(uploads.resolve(agent, 'missing' as FileUploadReceiptId)).toBeUndefined()
    const commandHandler = vi.fn((_invocation: unknown) => ({ kind: 'success' as const }))
    ctx.commands.register({
      name: 'files', description: 'Use staged files', input: { hint: '<task>', attachments: true },
      handler: commandHandler,
    })
    await ctx.commands.execute(
      agent,
      '/files inspect',
      [{ type: 'file', receiptId: receipt.receiptId }],
      new AbortController().signal,
    )
    expect(commandHandler.mock.calls[0]?.[0]).toMatchObject({
      attachments: [{ type: 'file', attachment: receipt.file }],
    })
    const image: ImageAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`),
      mediaType: 'image/png',
      bytes: 3,
      width: 1,
      height: 1,
    }
    saveImages.mockResolvedValueOnce([image])
    await controller.prompt(promptRequest([
      { type: 'file', receiptId: receipt.receiptId },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      { type: 'text', text: 'read it' },
    ]), USER_SOURCE)
    expect(followup).toHaveBeenCalledTimes(1)
    const message = followup.mock.calls[0]?.[0] as UserMessage
    expect(message.content).toEqual([
      { type: 'file', attachment: receipt.file },
      { type: 'image', attachment: image },
      { type: 'text', text: 'read it' },
    ])
  })

  it('stages a bounded byte stream and forwards cancellation to storage', async () => {
    const { controller, uploads, followup, saveFileStream } = await uploadHarness()
    const abort = new AbortController()
    const receipt = await uploads.uploadStream({
      sessionId: SESSION,
      data: (async function* (): AsyncIterable<Uint8Array> {
        yield Uint8Array.of(1, 2)
        yield Uint8Array.of(3, 4, 5)
      })(),
      signal: abort.signal,
      name: 'huge.bin',
    })
    expect(saveFileStream).toHaveBeenCalledWith(expect.objectContaining({
      signal: abort.signal,
      name: 'huge.bin',
    }))
    expect(receipt.file).toMatchObject({ name: 'huge.bin', bytes: 5 })
    await controller.prompt(promptRequest([{ type: 'file', receiptId: receipt.receiptId }]), USER_SOURCE)
    expect((followup.mock.calls[0]?.[0] as UserMessage).content).toEqual([
      { type: 'file', attachment: receipt.file },
    ])
  })

  it('stages an uploaded image and admits its receipt as that image, which commands do not accept', async () => {
    const { ctx, controller, uploads, agent, followup, saveImages } = await uploadHarness()
    saveImages.mockResolvedValueOnce([STAGED_IMAGE])
    const receipt = await uploads.uploadImageStream({
      sessionId: SESSION, data: chunks([1, 2], [3, 4]), mediaType: 'image/png', name: 'shot.png',
    })
    expect(saveImages).toHaveBeenCalledWith([{ data: Uint8Array.of(1, 2, 3, 4), mediaType: 'image/png', name: 'shot.png' }])
    expect(receipt.image).toEqual(STAGED_IMAGE)
    expect(uploads.resolve(agent, receipt.receiptId)).toEqual({ type: 'image', attachment: STAGED_IMAGE, encodedBytes: 4 })
    const commandHandler = vi.fn((_invocation: unknown) => ({ kind: 'success' as const }))
    ctx.commands.register({
      name: 'files', description: 'Use staged files', input: { hint: '<task>', attachments: true },
      handler: commandHandler,
    })
    await ctx.commands.execute(
      agent,
      '/files inspect',
      [{ type: 'file', receiptId: receipt.receiptId }],
      new AbortController().signal,
    )
    expect(commandHandler).not.toHaveBeenCalled()
    await controller.prompt(promptRequest([
      { type: 'file', receiptId: receipt.receiptId },
      { type: 'text', text: 'look' },
    ]), USER_SOURCE)
    expect((followup.mock.calls[0]?.[0] as UserMessage).content).toEqual([
      { type: 'image', attachment: STAGED_IMAGE },
      { type: 'text', text: 'look' },
    ])
    expect(saveImages).toHaveBeenCalledTimes(1)
  })

  it('refuses an uploaded image for a model without image input', async () => {
    const { controller, uploads, followup, saveImages, resolveModelInfo } = await uploadHarness()
    saveImages.mockResolvedValueOnce([STAGED_IMAGE])
    const receipt = await uploads.uploadImageStream({ sessionId: SESSION, data: chunks([1]), mediaType: 'image/png' })
    resolveModelInfo.mockResolvedValue({ provider: 'fixture', id: 'fixture-model', name: 'Fixture', inputModalities: ['text'] })
    await expect(controller.prompt(promptRequest([{ type: 'file', receiptId: receipt.receiptId }]), USER_SOURCE))
      .rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } })
    expect(followup).not.toHaveBeenCalled()
  })

  it('refuses image receipts whose uploads together exceed the message image-byte limit', async () => {
    const { controller, uploads, followup, saveImages } = await uploadHarness(undefined, {
      ...IMAGE_LIMITS, maxMessageImageBytes: 5,
    })
    saveImages.mockResolvedValue([STAGED_IMAGE])
    const first = await uploads.uploadImageStream({ sessionId: SESSION, data: chunks([1, 2, 3]), mediaType: 'image/png' })
    const second = await uploads.uploadImageStream({ sessionId: SESSION, data: chunks([4, 5, 6]), mediaType: 'image/png' })
    await expect(controller.prompt(promptRequest([
      { type: 'file', receiptId: first.receiptId },
      { type: 'file', receiptId: second.receiptId },
    ]), USER_SOURCE)).rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'IMAGES_TOO_LARGE' } })
    expect(followup).not.toHaveBeenCalled()
  })

  it('issues no receipt for an image upload cancelled after its last chunk or during storage', async () => {
    const { uploads, saveImages } = await uploadHarness()
    const afterBody = new AbortController()
    await expect(uploads.uploadImageStream({
      sessionId: SESSION,
      data: (async function* (): AsyncIterable<Uint8Array> {
        yield Uint8Array.of(1, 2, 3)
        afterBody.abort()
      })(),
      mediaType: 'image/png',
      signal: afterBody.signal,
    })).rejects.toThrow('failed to store file upload: AbortError')
    expect(saveImages).not.toHaveBeenCalled()
    const duringStorage = new AbortController()
    const stored = Promise.withResolvers<readonly ImageAttachmentRef[]>()
    saveImages.mockReturnValueOnce(stored.promise)
    const uploading = uploads.uploadImageStream({
      sessionId: SESSION, data: chunks([1, 2, 3]), mediaType: 'image/png', signal: duringStorage.signal,
    })
    await vi.waitFor(() => { expect(saveImages).toHaveBeenCalledOnce() })
    duringStorage.abort()
    stored.resolve([STAGED_IMAGE])
    // The image whose storage began stays stored; only its receipt is withheld.
    await expect(uploading).rejects.toThrow('failed to store file upload: AbortError')
  })

  it('refuses an image past the per-image byte limit without reading further, and an unaccepted type', async () => {
    const { uploads, saveImages } = await uploadHarness()
    const overLimit = (async function* (): AsyncIterable<Uint8Array> {
      yield Uint8Array.of(1, 2, 3)
      yield Uint8Array.of(4, 5)
      throw new Error('read past the limit')
    })()
    await expect(uploads.uploadImageStream({ sessionId: SESSION, data: overLimit, mediaType: 'image/png' }))
      .rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'IMAGE_TOO_LARGE' } })
    await expect(uploads.uploadImageStream({ sessionId: SESSION, data: chunks([1]), mediaType: 'image/bmp' }))
      .rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'UNSUPPORTED_IMAGE_TYPE' } })
    expect(saveImages).not.toHaveBeenCalled()
  })

  it('stops reading an image at the message byte limit when it is below the per-image limit', async () => {
    const { uploads, saveImages } = await uploadHarness(undefined, {
      ...IMAGE_LIMITS, maxImageBytes: 8, maxMessageImageBytes: 3,
    })
    const overLimit = (async function* (): AsyncIterable<Uint8Array> {
      yield Uint8Array.of(1, 2)
      yield Uint8Array.of(3, 4)
      throw new Error('read past the limit')
    })()
    await expect(uploads.uploadImageStream({ sessionId: SESSION, data: overLimit, mediaType: 'image/png' }))
      .rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'IMAGE_TOO_LARGE' } })
    expect(saveImages).not.toHaveBeenCalled()
  })

  it('keeps the stream name optional and maps storage failures through the same error vocabulary', async () => {
    const { uploads, saveFileStream } = await uploadHarness()
    const stream = (async function* (): AsyncIterable<Uint8Array> {})()
    await expect(uploads.uploadStream({ sessionId: SESSION, data: stream }))
      .resolves.toMatchObject({ file: { name: 'file', bytes: 0 } })
    expect(saveFileStream).toHaveBeenLastCalledWith({ data: stream })
    saveFileStream.mockRejectedValueOnce('disk offline')
    await expect(uploads.uploadStream({
      sessionId: SESSION,
      data: (async function* (): AsyncIterable<Uint8Array> { yield Uint8Array.of(1) })(),
    }))
      .rejects.toMatchObject({
        code: 'gateway/internal', message: 'failed to store file upload: disk offline',
      })
  })

  it('rejects a prompt citing a file that was never staged for the session', async () => {
    const { controller, followup, saveImages } = await uploadHarness()
    await expect(controller.prompt(promptRequest([
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      { type: 'file', receiptId: 'missing-receipt' as FileUploadReceiptId },
    ]), USER_SOURCE)).rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' } })
    expect(followup).not.toHaveBeenCalled()
    expect(saveImages).not.toHaveBeenCalled()
  })

  it('admits an image before the Agent has a model selection', async () => {
    const { ctx, controller, agent, followup, saveImages } = await uploadHarness()
    delete agent.options.provider
    delete agent.options.model
    expect(agent.model.current()).toBeUndefined()
    const resolveModel = vi.spyOn(ctx.llm, 'resolveModelInfo')
    const image: ImageAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`),
      mediaType: 'image/png', bytes: 3, width: 1, height: 1,
    }
    saveImages.mockResolvedValueOnce([image])

    await expect(controller.prompt(promptRequest([
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ]), USER_SOURCE)).resolves.toEqual({ accepted: true })

    expect(resolveModel).not.toHaveBeenCalled()
    expect(followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: [{ type: 'image', attachment: image }],
    }))
  })

  it('publishes no receipt when its exact Agent is disposed during storage', async () => {
    const { uploads, agent, saveFile, disposeAgent } = await uploadHarness()
    const saved = Promise.withResolvers<FileAttachmentRef>()
    saveFile.mockReturnValueOnce(saved.promise)
    const uploading = uploads.upload(agent, { data: 'AAAA', name: 'late.bin' }, new AbortController().signal)
    await vi.waitFor(() => { expect(saveFile).toHaveBeenCalledOnce() })
    await disposeAgent()
    saved.resolve({
      attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`), name: 'late.bin', bytes: 3,
    })
    await expect(uploading).rejects.toMatchObject({ code: 'session/not-found' })
  })

  it('withholds a receipt when its receiving Session detaches during storage', async () => {
    const { ctx, uploads, agent, saveFile, detachSession } = await uploadHarness()
    const saved = Promise.withResolvers<FileAttachmentRef>()
    saveFile.mockReturnValueOnce(saved.promise)
    const uploading = uploads.upload(agent, { data: 'AAAA', name: 'late.bin' }, new AbortController().signal)
    const rejected = expect(uploading).rejects.toMatchObject({ code: 'session/not-found' })
    await vi.waitFor(() => { expect(saveFile).toHaveBeenCalledOnce() })
    detachSession()
    expect(ctx.sessions.get(SESSION)).toBeUndefined()
    saved.resolve({
      attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`), name: 'late.bin', bytes: 3,
    })
    await rejected
  })

  it('does not store an upload for a detached receiving Session', async () => {
    const { uploads, agent, saveFile, detachSession } = await uploadHarness()
    detachSession()
    await expect(uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'session/not-found' })
    expect(saveFile).not.toHaveBeenCalled()
  })

  it.each(['encoded', 'stream'] as const)('withholds a %s receipt after cancellation during storage', async (mode) => {
    const { uploads, agent, saveFile, saveFileStream } = await uploadHarness()
    const abort = new AbortController()
    const stored = Promise.withResolvers<FileAttachmentRef>()
    const save = mode === 'encoded' ? saveFile : saveFileStream
    save.mockReturnValueOnce(stored.promise)
    const uploading = mode === 'encoded'
      ? uploads.upload(agent, { data: 'AAAA' }, abort.signal)
      : uploads.uploadStream({ sessionId: SESSION, data: chunks([1, 2, 3]), signal: abort.signal })
    await vi.waitFor(() => { expect(save).toHaveBeenCalledOnce() })
    abort.abort()
    stored.resolve({ attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`), name: 'file', bytes: 3 })
    await expect(uploading).rejects.toThrow()
  })

  it.each(['file', 'image'] as const)('does not resolve a cold target for an already-cancelled %s upload', async (mode) => {
    const { uploads, agent, disposeAgent, saveFileStream, saveImages } = await uploadHarness()
    await disposeAgent()
    const resolve = vi.fn(async () => agent)
    const dispose = uploads.registerAgentResolver(resolve)
    try {
      const abort = new AbortController()
      abort.abort()
      const request = { sessionId: SESSION, data: chunks([1, 2, 3]), signal: abort.signal }
      await expect(mode === 'file' ? uploads.uploadStream(request)
        : uploads.uploadImageStream({ ...request, mediaType: 'image/png' })).rejects.toThrow()
      expect(resolve).not.toHaveBeenCalled()
      expect(saveFileStream).not.toHaveBeenCalled()
      expect(saveImages).not.toHaveBeenCalled()
    } finally { dispose() }
  })

  it('does not start encoded storage for a detached Agent', async () => {
    const { uploads, agent, saveFile, disposeAgent } = await uploadHarness()
    await disposeAgent()
    await expect(uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'session/not-found' })
    expect(saveFile).not.toHaveBeenCalled()
  })

  it('does not persist an image if its Agent disappears while reading the body', async () => {
    const { uploads, saveImages, disposeAgent } = await uploadHarness()
    await expect(uploads.uploadImageStream({
      sessionId: SESSION,
      mediaType: 'image/png',
      data: (async function* (): AsyncIterable<Uint8Array> {
        yield Uint8Array.of(1, 2, 3)
        await disposeAgent()
      })(),
    })).rejects.toMatchObject({ code: 'session/not-found' })
    expect(saveImages).not.toHaveBeenCalled()
  })

  it.each(['file', 'image'] as const)('does not start %s storage if cancelled while the ordinary target resolver waits', async (mode) => {
    const { ctx, uploads, agent, disposeAgent, saveFileStream, saveImages } = await uploadHarness()
    await disposeAgent()
    const wait = Promise.withResolvers<undefined>()
    const resolve = vi.fn(async () => {
      await wait.promise
      await ctx.agents.register(agent)
      return agent
    })
    const dispose = uploads.registerAgentResolver(resolve)
    try {
      const abort = new AbortController()
      const request = { sessionId: SESSION, data: chunks([1, 2, 3]), signal: abort.signal }
      const pending = mode === 'file' ? uploads.uploadStream(request)
        : uploads.uploadImageStream({ ...request, mediaType: 'image/png' })
      const rejected = expect(pending).rejects.toThrow()
      await vi.waitFor(() => { expect(resolve).toHaveBeenCalledOnce() })
      abort.abort()
      wait.resolve(undefined)
      await rejected
      expect(saveFileStream).not.toHaveBeenCalled()
      expect(saveImages).not.toHaveBeenCalled()
    } finally { wait.resolve(undefined); dispose() }
  })

  it('resolves a cold ordinary Agent and releases the resolver with its registering fiber', async () => {
    const { ctx, uploads, agent, disposeAgent } = await uploadHarness()
    await disposeAgent()
    const resolveAgent = vi.fn(async () => {
      await ctx.agents.register(agent)
      return agent
    })
    const resolverOwner = {
      name: 'resolver-owner',
      inject: ['fileUploads'],
      apply: (owner: Context) => {
        owner.effect(() => owner.fileUploads.registerAgentResolver(resolveAgent), 'test: Agent resolver')
      },
    }
    const first = ctx.plugin(resolverOwner)
    await first
    expect(() => { ctx.fileUploads.registerAgentResolver(resolveAgent) }).toThrow('already registered')
    await expect(uploads.uploadStream({
      sessionId: SESSION,
      data: (async function* (): AsyncIterable<Uint8Array> { yield Uint8Array.of(1) })(),
    })).resolves.toMatchObject({ file: { bytes: 1 } })
    expect(resolveAgent).toHaveBeenCalledWith(SESSION)
    await first.dispose()
    const second = ctx.plugin(resolverOwner)
    await second
    expect(second.state).toBe(FiberState.ACTIVE)
    await second.dispose()
    const disposeResolver = ctx.fileUploads.registerAgentResolver(resolveAgent)
    disposeResolver()
    const replacement = vi.fn(async () => agent)
    const disposeReplacement = ctx.fileUploads.registerAgentResolver(replacement)
    disposeResolver()
    expect(() => { ctx.fileUploads.registerAgentResolver(replacement) }).toThrow('already registered')
    disposeReplacement()
  })

  it('rejects a cold upload when no Agent resolver is registered', async () => {
    const { uploads, disposeAgent } = await uploadHarness()
    await disposeAgent()
    await expect(uploads.uploadStream({
      sessionId: SESSION,
      data: (async function* (): AsyncIterable<Uint8Array> {})(),
    })).rejects.toMatchObject({ code: 'session/not-found' })
  })

  it('rejects subagent uploads before storing bytes', async () => {
    const child = await uploadHarness('subagent')
    await expect(child.uploads.upload(
      child.agent,
      { data: 'AAAA' },
      new AbortController().signal,
    )).rejects.toMatchObject({
      code: 'subagent/attachment-invalid',
      details: { reason: 'SUBAGENT_FILE_UNSUPPORTED' },
    })
    expect(child.saveFile).not.toHaveBeenCalled()
    await expect(child.uploads.uploadImageStream({ sessionId: SESSION, data: chunks([1]), mediaType: 'image/png' }))
      .rejects.toMatchObject({ code: 'subagent/attachment-invalid', details: { reason: 'SUBAGENT_FILE_UNSUPPORTED' } })
    expect(child.saveImages).not.toHaveBeenCalled()
  })

  it('isolates receipts by Session object even when Session ids match', async () => {
    const owner = await uploadHarness()
    const other = await uploadHarness()
    expect(other.agent.session.id).toBe(owner.agent.session.id)
    expect(other.agent.session).not.toBe(owner.agent.session)
    const receipt = await owner.uploads.upload(owner.agent, { data: 'AAAA' }, new AbortController().signal)
    const binding = owner.uploads.bindPrompt(owner.agent, [receipt.receiptId], 'owner-prompt')
    binding.commit()

    expect(owner.uploads.resolve(other.agent, receipt.receiptId)).toBeUndefined()
    expect(() => owner.uploads.bindPrompt(other.agent, [receipt.receiptId], 'other-prompt'))
      .toThrow(expect.objectContaining({ code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' } }))
    owner.uploads.retirePrompt(other.agent, 'owner-prompt')
    expect(owner.uploads.resolve(owner.agent, receipt.receiptId)).toEqual({ type: 'file', attachment: receipt.file })
    owner.uploads.retirePrompt(owner.agent, 'owner-prompt')
    expect(owner.uploads.resolve(owner.agent, receipt.receiptId)).toBeUndefined()
  })

  it('does not admit an owner-staged receipt for a different principal in the same Session', async () => {
    const { controller, uploads, agent, followup } = await uploadHarness()
    const receipt = await uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal)
    const request = promptRequest([{ type: 'file', receiptId: receipt.receiptId }])
    const before = agent.session.snapshotEvents()
    const guest = { ...USER_SOURCE, principal: { kind: 'test-guest', guest: 'different-principal' } } as MessageSource
    await expect(controller.prompt(request, guest)).rejects.toMatchObject({
      code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' },
    })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(followup).not.toHaveBeenCalled()
    await expect(controller.prompt(request, USER_SOURCE)).resolves.toEqual({ accepted: true })
    expect(followup).toHaveBeenCalledOnce()
  })

  it('retires accepted receipts after their rpcId becomes observable', async () => {
    const { controller, uploads, agent } = await uploadHarness()
    uploads.retirePrompt(agent, 'not-staged')
    const receipt = await uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal)
    await controller.prompt(promptRequest([{ type: 'file', receiptId: receipt.receiptId }]), USER_SOURCE)
    expect(uploads.resolve(agent, receipt.receiptId)).toEqual({ type: 'file', attachment: receipt.file })
    uploads.retirePrompt(agent, 'other-request')
    expect(uploads.resolve(agent, receipt.receiptId)).toEqual({ type: 'file', attachment: receipt.file })
    uploads.retirePrompt(agent, 'req-1')
    expect(uploads.resolve(agent, receipt.receiptId)).toBeUndefined()
  })

  it('retires observed prompt receipts and drops staged state with the Session', async () => {
    const first = await uploadHarness()
    const observed = await first.uploads.upload(
      first.agent,
      { data: 'AAAA' },
      new AbortController().signal,
    )
    await first.controller.prompt(promptRequest([{ type: 'file', receiptId: observed.receiptId }]), USER_SOURCE)
    first.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'extension event' }],
      source: { kind: 'user', rpcId: 1 } as never,
    }), { surfaceOp: 'append' })
    expect(first.uploads.resolve(first.agent, observed.receiptId)).toEqual({ type: 'file', attachment: observed.file })
    first.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'observed' }],
      source: { kind: 'user', rpcId: 'req-1' as SessionRequestId },
    }), { surfaceOp: 'append' })
    expect(first.uploads.resolve(first.agent, observed.receiptId)).toBeUndefined()

    const second = await uploadHarness()
    const abandoned = await second.uploads.upload(
      second.agent,
      { data: 'AAAA' },
      new AbortController().signal,
    )
    second.ctx.emit('session/disposed', second.agent.session)
    expect(second.uploads.resolve(second.agent, abandoned.receiptId)).toBeUndefined()
  })

  it.each(['text', 'mode', 'timezone', 'retry', 'principal'] as const)('refuses an occupied request key with changed %s', async (change) => {
    const { controller, agent, followup } = await uploadHarness()
    const request = promptRequest([{ type: 'text', text: 'original' }])
    await controller.prompt(request, USER_SOURCE)
    const before = agent.session.snapshotEvents()
    const altered = change === 'text' ? { ...request, content: [{ type: 'text' as const, text: 'different' }] }
      : change === 'mode' ? { ...request, mode: 'steer' as const }
        : change === 'retry' ? { ...request, content: [] } : request
    const source = change === 'retry' ? { ...USER_SOURCE, kind: 'retry' as const } as MessageSource
      : change === 'timezone' ? { ...USER_SOURCE, clientTimeZone: 'UTC' }
        : change === 'principal' ? { ...USER_SOURCE, principal: { kind: 'test-guest', guest: 'other' } } as MessageSource : USER_SOURCE
    await expect(controller.prompt(altered, source)).rejects.toMatchObject({ code: 'session/request-conflict' })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(followup).toHaveBeenCalledOnce()
    await expect(controller.prompt(request, USER_SOURCE)).resolves.toEqual({ accepted: true })
  })

  it('retains original wire identity after queue edit and retirement of an attachment receipt', async () => {
    const { controller, uploads, agent, followup } = await uploadHarness()
    const text = promptRequest([{ type: 'text', text: 'original' }])
    await controller.prompt(text, USER_SOURCE)
    const messageId = agent.inbox.nextTurn[0]!.id
    await controller.updateQueue({ sessionId: agent.id, itemId: messageId, action: {
      kind: 'edit', content: [{ type: 'text', text: 'edited' }],
    } })
    const before = agent.session.snapshotEvents()
    await expect(controller.prompt(text, USER_SOURCE)).resolves.toEqual({ accepted: true })
    await expect(controller.prompt(promptRequest([{ type: 'text', text: 'edited' }]), USER_SOURCE))
      .rejects.toMatchObject({ code: 'session/request-conflict' })
    expect(agent.inbox.nextTurn[0]!.id).toBe(messageId)
    expect(agent.session.snapshotEvents()).toEqual(before)
    const file = await uploads.upload(agent, { data: 'AAAA', name: 'first' }, new AbortController().signal)
    const other = await uploads.upload(agent, { data: 'AQID', name: 'second' }, new AbortController().signal)
    const requestId = 'req-file' as SessionRequestId
    const source: MessageSource = { kind: 'user', rpcId: requestId }
    const request = { ...promptRequest([{ type: 'file', receiptId: file.receiptId }]), requestId }
    await controller.prompt(request, source)
    uploads.retirePrompt(agent, requestId)
    const fileBefore = agent.session.snapshotEvents()
    await expect(controller.prompt(request, source)).resolves.toEqual({ accepted: true })
    await expect(controller.prompt({ ...request, content: [{ type: 'file', receiptId: other.receiptId }] }, source))
      .rejects.toMatchObject({ code: 'session/request-conflict' })
    expect(agent.session.snapshotEvents()).toEqual(fileBefore)
    expect(followup).toHaveBeenCalledTimes(2)
  })

  it('refuses two distinct first insertions with one request key', async () => {
    const { controller, agent, followup } = await uploadHarness()
    const request = promptRequest([{ type: 'text', text: 'once' }])
    await controller.prompt(request, USER_SOURCE)
    const first = agent.inbox.nextTurn[0]!
    const duplicate = createUserMessage({ content: first.content, source: first.source })
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 1, inserted: [duplicate] })
    const before = agent.session.snapshotEvents()
    await expect(controller.prompt(request, USER_SOURCE)).rejects.toMatchObject({ code: 'session/request-unknown' })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(followup).toHaveBeenCalledOnce()
  })

  it('deduplicates a retried rpcId already present in the Agent inbox', async () => {
    const { controller, followup } = await uploadHarness()
    const request = promptRequest([{ type: 'text', text: 'once' }])
    await controller.prompt(request, USER_SOURCE)
    await expect(controller.prompt(request, USER_SOURCE)).resolves.toEqual({ accepted: true })
    expect(followup).toHaveBeenCalledOnce()
  })

  it.each(['claimed', 'removed'] as const)('deduplicates a %s input before user/message is logged', async (state) => {
    const { controller, uploads, agent, followup } = await uploadHarness()
    const file = await uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal)
    const request = promptRequest([{ type: 'file', receiptId: file.receiptId }])
    await controller.prompt(request, USER_SOURCE)
    if (state === 'removed') {
      await controller.updateQueue({ sessionId: agent.id, itemId: agent.inbox.nextTurn[0]!.id, action: { kind: 'remove' } })
      expect(uploads.resolve(agent, file.receiptId)).toBeUndefined()
    } else {
      agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
      agent.inbox.clear()
    }
    expect(agent.inbox.nextTurn).toEqual([])
    await expect(controller.prompt(request, USER_SOURCE)).resolves.toEqual({ accepted: true })
    expect(followup).toHaveBeenCalledOnce()
  })

  it('does not reuse inherited acceptance when a copied message is reinserted in the child', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(MemorySessionDataService)
    const ancestor = await createUnpublishedSession(ctx, { id: brandString<SessionId>('ancestor') })
    const message = createUserMessage({ content: [{ type: 'text', text: 'parent input' }], source: USER_SOURCE })
    ancestor.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    ancestor.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    const { controller, agent, followup } = await uploadHarness(undefined, IMAGE_LIMITS, ancestor.snapshotEvents())
    agent.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message] })
    const request = promptRequest([{ type: 'text', text: 'child input' }])
    await controller.prompt(request, USER_SOURCE)
    await controller.prompt(request, USER_SOURCE)
    expect(followup).toHaveBeenCalledOnce()
    expect(agent.inbox.nextTurn[0]?.id).not.toBe(message.id)
  })

  it('refuses to confirm a legacy insertion already removed without original proof', async () => {
    const { controller, agent, followup } = await uploadHarness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'accepted' }], source: USER_SOURCE })
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })
    await expect(controller.prompt(promptRequest([{ type: 'text', text: 'retry' }]), USER_SOURCE))
      .rejects.toMatchObject({ code: 'session/request-unknown' })
    expect(followup).not.toHaveBeenCalled()
  })

  it.each(['queue', 'steer'] as const)('accepts concurrent %s retries only once after asynchronous preparation', async (mode) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let calls = 0
    const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementation(async (content) => {
      if (++calls === 2) entered.resolve(undefined)
      await release.promise
      return admit(content)
    })
    const request = { ...promptRequest([{ type: 'text', text: 'once' }]), mode }
    const prompting = Promise.all([controller.prompt(request, USER_SOURCE), controller.prompt(request, USER_SOURCE)])
    onTestFinished(async () => {
      release.resolve(undefined)
      await Promise.allSettled([prompting])
    })
    await entered.promise
    release.resolve(undefined)
    await expect(prompting).resolves.toEqual([{ accepted: true }, { accepted: true }])
    expect(followup).toHaveBeenCalledTimes(mode === 'queue' ? 1 : 0)
    expect(agent.inbox.nextTurn).toHaveLength(mode === 'queue' ? 1 : 0)
    expect(agent.inbox.nextStep).toHaveLength(mode === 'steer' ? 1 : 0)
  })

  it.each(['success', 'failure'] as const)('refuses a concurrent changed wire after preparation %s', async (outcome) => {
    const { ctx, controller, agent, followup } = await uploadHarness()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
      entered.resolve(undefined)
      await release.promise
      if (outcome === 'failure') throw new Error('preparation failed')
      return admit(content)
    })
    const losing = controller.prompt(promptRequest([{ type: 'text', text: 'loser' }]), USER_SOURCE)
    const settled = losing.catch((error: unknown) => error)
    onTestFinished(async () => { release.resolve(undefined); await settled })
    await entered.promise
    const winning = promptRequest([{ type: 'text', text: 'winner' }])
    await controller.prompt(winning, USER_SOURCE)
    const before = agent.session.snapshotEvents()
    release.resolve(undefined)
    expect(await settled).toMatchObject({ code: 'session/request-conflict' })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(followup).toHaveBeenCalledOnce()
  })

  it('skips image preparation for a serialized retry already accepted', async () => {
    const { controller, followup, saveImages } = await uploadHarness()
    const release = Promise.withResolvers<readonly ImageAttachmentRef[]>()
    saveImages.mockReturnValueOnce(release.promise)
    const request = promptRequest([{ type: 'image', mediaType: 'image/png', data: 'AAAA' }])
    const prompting = Promise.all([controller.prompt(request, USER_SOURCE), controller.prompt(request, USER_SOURCE)])
    onTestFinished(async () => {
      release.resolve([STAGED_IMAGE])
      await Promise.allSettled([prompting])
    })
    await vi.waitFor(() => { expect(saveImages).toHaveBeenCalledOnce() })
    release.resolve([STAGED_IMAGE])
    await expect(prompting).resolves.toEqual([{ accepted: true }, { accepted: true }])
    expect(saveImages).toHaveBeenCalledOnce()
    expect(followup).toHaveBeenCalledOnce()
  })

  it('acknowledges acceptance when concurrent preparation fails after another call accepts', async () => {
    const { ctx, controller, followup } = await uploadHarness()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async () => {
      entered.resolve(undefined)
      await release.promise
      throw new Error('preparation failed')
    })
    const request = promptRequest([{ type: 'text', text: 'once' }])
    const prompting = controller.prompt(request, USER_SOURCE)
    onTestFinished(async () => {
      release.resolve(undefined)
      await Promise.allSettled([prompting])
    })
    await entered.promise
    await expect(controller.prompt(request, USER_SOURCE)).resolves.toEqual({ accepted: true })
    release.resolve(undefined)
    await expect(prompting).resolves.toEqual({ accepted: true })
    expect(followup).toHaveBeenCalledOnce()
  })

  it('refuses to confirm a legacy rpcId in the durable log without original proof', async () => {
    const { controller, agent, followup } = await uploadHarness()
    const request = promptRequest([{ type: 'text', text: 'once' }])
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'unidentified' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'accepted' }],
      source: { kind: 'user', rpcId: request.requestId },
    }), { surfaceOp: 'append' })

    await expect(controller.prompt(request, USER_SOURCE)).rejects.toMatchObject({ code: 'session/request-unknown' })
    expect(followup).not.toHaveBeenCalled()
  })

  it('rejects when the Agent disappears during prompt admission', async () => {
    const { controller, saveImages, disposeAgent } = await uploadHarness()
    const admitted = Promise.withResolvers<readonly ImageAttachmentRef[]>()
    saveImages.mockReturnValueOnce(admitted.promise)
    const prompting = controller.prompt(promptRequest([
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ]), USER_SOURCE)
    await vi.waitFor(() => { expect(saveImages).toHaveBeenCalledOnce() })
    await disposeAgent()
    admitted.resolve([{
      attachmentId: brandString<AttachmentId>('admitted-image'), mediaType: 'image/png', bytes: 3, width: 1, height: 1,
    }])
    await expect(prompting).rejects.toMatchObject({ code: 'session/not-found' })
  })

  it('rejects when a previously bound receipt retires during image admission', async () => {
    const { controller, uploads, agent, saveImages } = await uploadHarness()
    const receipt = await uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal)
    await controller.prompt(promptRequest([{ type: 'file', receiptId: receipt.receiptId }]), USER_SOURCE)
    const admitted = Promise.withResolvers<readonly ImageAttachmentRef[]>()
    saveImages.mockReturnValueOnce(admitted.promise)
    const prompting = controller.prompt({
      ...promptRequest([
        { type: 'file', receiptId: receipt.receiptId },
        { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      ]),
      requestId: 'req-2' as SessionRequestId,
    }, { kind: 'user', rpcId: 'req-2' as SessionRequestId })
    await vi.waitFor(() => { expect(saveImages).toHaveBeenCalledOnce() })
    uploads.retirePrompt(agent, 'req-1')
    admitted.resolve([{
      attachmentId: brandString<AttachmentId>('admitted-image'), mediaType: 'image/png', bytes: 3, width: 1, height: 1,
    }])
    await expect(prompting).rejects.toMatchObject({
      code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' },
    })
  })

  it('keeps the prior receipt binding when a later prompt attempt fails', async () => {
    const { controller, uploads, agent, followup } = await uploadHarness()
    const receipt = await uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal)
    await controller.prompt(promptRequest([{ type: 'file', receiptId: receipt.receiptId }]), USER_SOURCE)
    followup.mockImplementationOnce(() => { throw new Error('busy') })
    await expect(controller.prompt({
      ...promptRequest([{ type: 'file', receiptId: receipt.receiptId }]),
      requestId: 'req-2' as SessionRequestId,
    }, { kind: 'user', rpcId: 'req-2' as SessionRequestId })).rejects.toMatchObject({ code: 'session/agent-busy' })
    uploads.retirePrompt(agent, 'req-1')
    expect(uploads.resolve(agent, receipt.receiptId)).toBeUndefined()
  })

  it('restores an unbound receipt after prompt delivery fails', async () => {
    const { controller, uploads, agent, followup } = await uploadHarness()
    const receipt = await uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal)
    followup.mockImplementationOnce(() => { throw new Error('busy') })
    await expect(controller.prompt(promptRequest([
      { type: 'file', receiptId: receipt.receiptId },
    ]), USER_SOURCE)).rejects.toMatchObject({ code: 'session/agent-busy' })
    uploads.retirePrompt(agent, 'req-1')
    expect(uploads.resolve(agent, receipt.receiptId)).toEqual({ type: 'file', attachment: receipt.file })
  })

  it('retires a prompt-bound receipt when its queued occurrence is removed', async () => {
    const { controller, uploads, agent, followup } = await uploadHarness()
    const receipt = await uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal)
    await controller.prompt(promptRequest([{ type: 'file', receiptId: receipt.receiptId }]), USER_SOURCE)
    const queued = followup.mock.calls[0]?.[0] as UserMessage
    agent.inbox.append('next-turn', queued)
    expect(await controller.updateQueue({
      sessionId: SESSION,
      itemId: queued.id,
      action: { kind: 'remove' },
    })).toEqual({ accepted: true })
    expect(uploads.resolve(agent, receipt.receiptId)).toBeUndefined()
  })

  it('keeps separate names for identical bytes uploaded more than once', async () => {
    const { controller, uploads, agent, followup } = await uploadHarness()
    const first = await uploads.upload(agent, { data: 'AAAA', name: 'first.txt' }, new AbortController().signal)
    const second = await uploads.upload(agent, { data: 'AAAA', name: 'second.txt' }, new AbortController().signal)
    expect(first.file.attachmentId).toBe(second.file.attachmentId)
    expect(first.receiptId).not.toBe(second.receiptId)

    await controller.prompt(promptRequest([
      { type: 'file', receiptId: first.receiptId },
      { type: 'file', receiptId: second.receiptId },
    ]), USER_SOURCE)

    const message = followup.mock.calls[0]?.[0] as UserMessage
    expect(message.content).toEqual([
      { type: 'file', attachment: first.file },
      { type: 'file', attachment: second.file },
    ])
  })

  it('maps a non-canonical payload to the wire attachment error', async () => {
    const { uploads, agent, saveFile } = await uploadHarness()
    await expect(uploads.upload(agent, { data: 'not base64!!' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'session/attachment-invalid', details: { reason: 'INVALID_FILE_BASE64' } })
    expect(saveFile).not.toHaveBeenCalled()
  })

  it('maps an unexpected storage failure to the internal wire error', async () => {
    const { uploads, agent, saveFile } = await uploadHarness()
    saveFile.mockRejectedValueOnce(new Error('disk unavailable'))
    await expect(uploads.upload(agent, { data: 'AAAA' }, new AbortController().signal))
      .rejects.toMatchObject({
        code: 'gateway/internal',
        message: 'failed to store file upload: Error: disk unavailable',
      })
  })
})
