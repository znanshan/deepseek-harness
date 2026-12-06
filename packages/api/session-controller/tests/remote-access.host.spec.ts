/**
 * Session Controller under non-owner callers: the Session resource kind it
 * registers and its default resolver, which supplies the identities of
 * `session/page` and `session/follow`, `session/list`, `session/search`, and
 * `session/control` called through a `global` role and filtered per Session
 * through `remoteAccess.allows()`, the caller recorded on prompt sources, and
 * `session/projections` admitted per Session through the Gateway.
 */

import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import type { RemoteAccessBinding, RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import { remoteMethods, type PeerId, type PeerScope, type Principal, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type SessionController from '../src/index.ts'
import { ApiSessionList } from '../src/list.ts'
import type { SessionControlFrame, SessionRequestId, SessionSearchValue } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Test-only non-owner caller shared by the access specs. */
    'test-guest': { readonly kind: 'test-guest'; readonly guest: string }
  }
}

const OWNER: Principal = { kind: 'owner' }
const GUEST: Principal = { kind: 'test-guest', guest: 'session-controller' }
const SHARED = brandString<SessionId>('shared-session')
const PRIVATE = brandString<SessionId>('private-session')

/** Calls the Session list and control methods; each item still needs a Session role. */
const LISTER: RemoteAccessRole<'global'> = { name: 'test:session-lister', resource: 'global', actions: ['session/list', 'session/control'] }
/** Reads one Session: its list row, its control projections, and its stored projections. */
const READER: RemoteAccessRole<'session'> = {
  name: 'test:session-reader', resource: 'session', actions: ['session/list', 'session/control', 'session/projections'],
}
const LIST_CALLS: RemoteAccessBinding = { role: LISTER, resource: { kind: 'global' } }
const READS_SHARED: RemoteAccessBinding = { role: READER, resource: { kind: 'session', id: SHARED } }
const SEARCH_CALLS: RemoteAccessBinding = {
  role: { name: 'test:session-searcher', resource: 'global', actions: ['session/search'] },
  resource: { kind: 'global' },
}
const SEARCHES_SHARED: RemoteAccessBinding = {
  role: { name: 'test:session-search-reader', resource: 'session', actions: ['session/search'] },
  resource: { kind: 'session', id: SHARED },
}

const owned = new Set<Context>()
afterEach(async () => {
  await Promise.all([...owned].map(ctx => ctx.fiber.dispose()))
  owned.clear()
})

/**
 * Register the guest policy.
 * @returns the bindings the policy answers with; edits apply from the next Remote call.
 */
function guestPolicy(ctx: Context, ...bindings: RemoteAccessBinding[]): RemoteAccessBinding[] {
  const held = [...bindings]
  ctx.remoteAccess.registerPolicy('test-guest', { bindings: () => held })
  return held
}

/** Invoke `session/<method>` as the guest through the Gateway. */
function guestCall(ctx: Context, method: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
  const peer: PeerScope = { id: 'session-access-peer' as PeerId, ctx, principal: GUEST, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} }
  return ctx.typertGateway.invoke({ peer, namespace: 'session', method, args })
}

async function harness(): Promise<{
  readonly ctx: Context
  readonly controller: SessionController
  readonly shared: Agent
  readonly hidden: Agent
  /** The Context a Gateway dispatch of `session/<method>` binds for `principal`. */
  readonly as: (principal: Principal, method: string) => Context
}> {
  const ctx = new Context()
  owned.add(ctx)
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const shared = await loop.create(SHARED, {}, { cwd: '/tmp' })
  const hidden = await loop.create(PRIVATE, {}, { cwd: '/tmp' })
  const controller = await createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
  const as = (principal: Principal, method: string): Context => {
    const invocation: RemoteInvocation = {
      request: { namespace: 'session', method, args: {} },
      service: 'sessionController',
      peer: { id: 'session-access-peer' as PeerId, ctx, principal, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
      signal: new AbortController().signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    return ctx.extend({ invocation })
  }
  return { ctx, controller, shared, hidden, as }
}

function message(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

describe('Session Controller access', () => {
  it('does not use a Session model grant to mutate the installation default', async () => {
    const { ctx, shared } = await harness()
    await ctx.plugin(TypertGatewayService)
    class FixtureAdapter extends LlmAdapter {
      override async listModels() { return [{ provider: 'qualified-model', id: 'one', name: 'One' }] }
      override async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
      override async *stream() { /* no model invocation */ }
    }
    ctx.llm.registerAdapter(['qualified-model'], new FixtureAdapter())
    const selection = { provider: 'qualified-model', model: 'one' }
    const save = vi.spyOn(ctx.agentDefaultModel, 'saveSelection')
    let global = false
    let defaultEffect = false
    let liveEffect = true
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'local-model', resource: 'session', actions: ['session/selectModel'] },
        resource: { kind: 'session', id: SHARED },
      }, ...global ? [{
        role: { name: 'global-model', resource: 'global' as const, actions: ['session/selectModel'] as const },
        resource: { kind: 'global' as const },
      }] : []],
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: (request, effect) => {
        const cut = effect as { kind: string; session: Agent['session']; selected: typeof selection }
        return cut.session === shared.session && cut.selected.provider === selection.provider
          && cut.selected.model === selection.model
          && (cut.kind === 'session-model' ? liveEffect : cut.kind === 'session-model-default'
            && request.resources[0]?.kind === 'global' && defaultEffect)
          ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const select = () => guestCall(ctx, 'selectModel', { request: { sessionId: SHARED, ...selection } })
    await expect(select()).resolves.toEqual({ selected: selection })
    expect(save).not.toHaveBeenCalled()
    global = true
    await expect(select()).resolves.toEqual({ selected: selection })
    expect(save).not.toHaveBeenCalled()
    defaultEffect = true
    await expect(select()).resolves.toEqual({ selected: selection })
    expect(save).toHaveBeenCalledExactlyOnceWith(selection)
    liveEffect = false
    const before = shared.session.snapshotEvents()
    await expect(select()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(shared.session.snapshotEvents()).toEqual(before)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('qualified live commands do not activate a missing or cold identity', async () => {
    const { ctx } = await harness()
    await ctx.plugin(TypertGatewayService)
    const id = brandString<SessionId>('cold-command-target')
    const resume = vi.spyOn(ctx.agents, 'resume')
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'cold-command', resource: 'session', actions: [
          'session/prompt', 'session/rename', 'session/updateQueue', 'session/cancel', 'session/selectModel',
        ] },
        resource: { kind: 'session', id },
      }],
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: () => ({ kind: 'allow' }),
    })
    for (const [method, request] of [
      ['prompt', { sessionId: id, requestId: 'cold-prompt', mode: 'queue', content: [{ type: 'text', text: 'x' }] }],
      ['rename', { sessionId: id, title: 'x' }],
      ['updateQueue', { sessionId: id, itemId: 'absent', action: { kind: 'edit', content: [{ type: 'text', text: 'x' }] } }],
      ['cancel', { sessionId: id }],
      ['selectModel', { sessionId: id, provider: 'p', model: 'm' }],
    ] as const) await expect(guestCall(ctx, method, { request })).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(resume).not.toHaveBeenCalled()
    expect(ctx.sessions.get(id)).toBeUndefined()
    expect(ctx.agents.get(id)).toBeUndefined()
  })

  it('independently qualifies concrete live command effects and rejects changed eligibility before prompt append', async () => {
    const { ctx, shared, hidden } = await harness()
    await ctx.plugin(TypertGatewayService)
    shared.inbox.append('next-turn', message('pending text'))
    let input = shared.inbox.nextTurn[0]!
    let allow = false
    let allowRemove = false
    let checks = 0
    const seen: string[] = []
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [SHARED, PRIVATE].map(id => ({
        role: { name: 'test:command', resource: 'session' as const, actions: [
          'session/prompt', 'session/rename', 'session/updateQueue', 'session/cancel', 'session/selectModel',
        ] },
        resource: { kind: 'session' as const, id },
      })),
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: (request, effect) => {
        const cut = effect as { kind: string; session?: Agent['session']; agent?: Agent; message?: ReturnType<typeof message> }
        seen.push(cut.kind)
        checks++
        const session = cut.session ?? cut.agent?.session
        const action = (request.args as { request?: { action?: { kind?: string } } }).request?.action?.kind
        return allow && session === shared.session && (cut.kind !== 'session-queue'
          || (cut.message === input && (action !== 'remove' || allowRemove)))
          ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const invoke = (method: string, request: Record<string, unknown>) => guestCall(ctx, method, { request })
    const prompt = (requestId: string) => invoke('prompt', { sessionId: SHARED, requestId, mode: 'queue',
      content: [{ type: 'text', text: 'authorized text' }] })
    const queue = (action: Record<string, unknown>) => invoke('updateQueue', { sessionId: SHARED, itemId: input.id, action })
    const before = shared.session.snapshotEvents()
    const hiddenBefore = hidden.session.snapshotEvents()
    const cancel = vi.spyOn(shared, 'cancel')
    for (const [method, request] of [
      ['prompt', { sessionId: SHARED, requestId: 'unqualified', mode: 'queue', content: [{ type: 'text', text: 'denied' }] }],
      ['rename', { sessionId: SHARED, title: 'denied' }],
      ['updateQueue', { sessionId: SHARED, itemId: input.id, action: { kind: 'edit', content: [{ type: 'text', text: 'denied' }] } }],
      ['cancel', { sessionId: SHARED }],
      ['selectModel', { sessionId: SHARED, provider: 'p', model: 'm' }],
    ] as const) await expect(invoke(method, request)).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(shared.session.snapshotEvents()).toEqual(before)
    expect(hidden.session.snapshotEvents()).toEqual(hiddenBefore)
    expect(cancel).not.toHaveBeenCalled()
    expect(seen).toEqual(expect.arrayContaining(['session-prompt', 'session-rename', 'session-queue', 'session-cancel', 'session-model']))
    allow = true
    await expect(queue({ kind: 'remove' })).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(queue({ kind: 'steer' })).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(queue({ kind: 'edit', content: [{ type: 'text', text: 'edited text' }] })).resolves.toEqual({ accepted: true })
    expect(shared.inbox.nextTurn.find(item => item.id === input.id)?.content).toEqual([{ type: 'text', text: 'edited text' }])
    input = shared.inbox.nextTurn.find(item => item.id === input.id)!
    shared.inbox.append('next-turn', message('other pending text'))
    const other = shared.inbox.nextTurn.find(item => item.id !== input.id)!
    allowRemove = true
    await expect(queue({ kind: 'remove' })).resolves.toEqual({ accepted: true })
    expect(shared.inbox.nextTurn).toEqual([other])
    await expect(queue({ kind: 'remove' })).rejects.toMatchObject({ code: 'remote-access/denied' })
    const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const spy = vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementation(async (content) => {
      entered.resolve(undefined)
      await release.promise
      return admit(content)
    })
    const pending = prompt('withdrawn')
    const rejected = expect(pending).rejects.toMatchObject({ code: 'remote-access/denied' })
    await entered.promise
    allow = false
    release.resolve(undefined)
    await rejected
    spy.mockRestore()
    allow = true
    const previousChecks = checks
    await expect(prompt('permitted')).resolves.toEqual({ accepted: true })
    expect(checks).toBeGreaterThan(previousChecks)
    const accepted = shared.session.snapshotEvents()
    await expect(prompt('permitted')).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(shared.session.snapshotEvents()).toEqual(accepted)
  })

  it('qualifies the actual follow opening and refuses subsequent frames after observed eligibility is withdrawn', async () => {
    const { ctx, shared } = await harness()
    await ctx.plugin(TypertGatewayService)
    let allowed = false
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'test:follow', resource: 'session', actions: ['session/follow'] },
        resource: { kind: 'session', id: SHARED },
      }],
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: (_request, effect) => {
        const cut = effect as { kind: string; observation: import('@deepseek-ai/dsh-session-query').SessionObservation }
        return allowed && cut.kind === 'session-follow-opening' && cut.observation.header.id === SHARED
          ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const peer: PeerScope = { id: 'qualified-follow-peer' as PeerId, ctx, principal: GUEST, interactions: 'none',
      signal: new AbortController().signal, dispose: async () => {} }
    const follow = async () => (await ctx.typertGateway.stream({ peer, namespace: 'session', method: 'follow',
      args: { request: { address: { kind: 'session', sessionId: SHARED } } } }))[Symbol.asyncIterator]()
    const denied = await follow()
    try { await expect(denied.next()).rejects.toMatchObject({ code: 'remote-access/denied' }) }
    finally { await denied.return?.() }
    allowed = true
    const opened = await follow()
    try {
      expect((await opened.next()).value).toMatchObject({ type: 'snapshot' })
      allowed = false
      shared.session.append('user/message', message('private after cut'), { surfaceOp: 'append' })
      await expect(opened.next()).rejects.toMatchObject({ code: 'remote-access/denied' })
    } finally { await opened.return?.() }
  })

  it('qualifies a real cold follow recovery before writing the interrupted closers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-follow-guard-'))
    const ctx = new Context()
    const id = brandString<SessionId>('cold-follow-guard')
    try {
      await ctx.plugin(TypertRegistry)
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlPersistence, { root, compression: 'none' })
      await mountAgentLoopTestHarness(ctx)
      const writer = await ctx.sessionPersistence.create(buildSessionHeader(id, { cwd: root }))
      await writer.append([{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }])
      await writer.close()
      const stored = (await ctx.sessionPersistence.stat(id))!
      const path = stored.location!.path
      const before = await readFile(path)
      await createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: root })
      await ctx.plugin(TypertGatewayService)
      let allowResume = false
      const checked = vi.fn((_request, effect: unknown) => {
        const cut = effect as { kind: string; observation?: { header: { id: SessionId } }; session?: Agent['session'] }
        if (cut.kind === 'session-follow-opening' && cut.observation?.header.id === id) return { kind: 'allow' as const }
        if (cut.kind === 'session-resume' && cut.session?.id === id && allowResume) return { kind: 'allow' as const }
        return { kind: 'deny' as const, reason: 'no-allow' as const }
      })
      ctx.remoteAccess.registerPolicy('test-guest', {
        bindings: () => [{ role: { name: 'test:cold-follow', resource: 'session', actions: ['session/follow'] }, resource: { kind: 'session', id } }],
        qualifyCall: async () => ({ kind: 'allow' }),
        qualifyObserved: checked,
      })
      const peer: PeerScope = { id: 'qualified-cold-follow' as PeerId, ctx, principal: GUEST, interactions: 'none', signal: new AbortController().signal, dispose: async () => {} }
      const follow = async () => (await ctx.typertGateway.stream({ peer, namespace: 'session', method: 'follow',
        args: { request: { address: { kind: 'session', sessionId: id }, activate: true } } }))[Symbol.asyncIterator]()
      const failure = vi.fn()
      ctx.on('api-session/error', failure)
      const denied = await follow()
      try {
        expect((await denied.next()).value).toMatchObject({ type: 'snapshot' })
        await vi.waitFor(() => expect(failure.mock.calls.length > 0 || ctx.agents.get(id) !== undefined).toBe(true))
        expect(failure).toHaveBeenCalledWith(id, 'Session activation is unavailable')
        expect(ctx.agents.get(id)).toBeUndefined()
        expect(ctx.sessions.get(id)).toBeUndefined()
        expect(await readFile(path)).toEqual(before)
        expect(checked.mock.calls.some(([, effect]) => (effect as { kind: string }).kind === 'session-resume')).toBe(true)
      } finally { await denied.return?.() }
      allowResume = true
      const admitted = await follow()
      try {
        expect((await admitted.next()).value).toMatchObject({ type: 'snapshot' })
        await vi.waitFor(() => expect(ctx.agents.get(id)).toBeDefined())
        expect(ctx.sessions.get(id)?.snapshotEvents().map(event => event.type)).toContain('turn/end')
      } finally { await admitted.return?.() }
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
  it('requires both call qualification and the actual projected read cut', async () => {
    const { ctx, shared, hidden } = await harness()
    await ctx.plugin(TypertGatewayService)
    shared.session.append('user/message', message('public-cut'), { surfaceOp: 'append' })
    hidden.session.append('user/message', message('private-cut'), { surfaceOp: 'append' })
    let preflight = true
    let observed = true
    const missing = brandString<SessionId>('missing-cut')
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [SHARED, PRIVATE, missing].map(id => ({
        role: { name: 'test:cut', resource: 'session', actions: ['session/page', 'session/events', 'session/projections'] },
        resource: { kind: 'session', id },
      })),
      qualifyCall: async () => preflight ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' },
      qualifyObserved: (request, effect) => {
        const cut = effect as { kind: string; observation: import('@deepseek-ai/dsh-session-query').SessionObservation }
        const kind = request.action === 'session/projections' ? 'session-projection-read' : 'session-history-page'
        return observed && cut.kind === kind && cut.observation.header.id === SHARED && cut.observation.projections !== undefined
          ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const read = (method: string, id: SessionId) => guestCall(ctx, method, { request: method === 'projections'
      ? { sessionId: id } : { address: { kind: 'session', sessionId: id } } })
    for (const method of ['page', 'events', 'projections']) {
      preflight = false
      await expect(read(method, SHARED)).rejects.toMatchObject({ code: 'remote-access/denied' })
      preflight = true
      await expect(read(method, PRIVATE)).rejects.toMatchObject({ code: 'remote-access/denied' })
      await expect(read(method, missing)).rejects.toMatchObject({ code: 'remote-access/denied' })
      observed = false
      await expect(read(method, SHARED)).rejects.toMatchObject({ code: 'remote-access/denied' })
      observed = true
      const result = await read(method, SHARED)
      if (method === 'projections') expect(result).toMatchObject({ kind: 'sequenced' })
      else expect(JSON.stringify(result)).toContain('public-cut')
    }
  })

  it('qualifies every passive state sample and the independent final wait output', async () => {
    const { ctx, shared } = await harness()
    await ctx.plugin(TypertGatewayService)
    let allowState = false
    let allowOutput = false
    const seen: string[] = []
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'test:wait', resource: 'session', actions: ['session/wait', 'session/observeState'] },
        resource: { kind: 'session', id: SHARED },
      }],
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: (_request, effect) => {
        const cut = effect as { kind: string; observation: import('@deepseek-ai/dsh-session-query').SessionObservation }
        seen.push(cut.kind)
        return cut.observation.header.id === SHARED && (cut.kind === 'session-state-read' ? allowState : cut.kind === 'session-wait-output' && allowOutput)
          ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const wait = () => guestCall(ctx, 'wait', { request: { sessionId: SHARED, timeoutMs: 1000 } })
    await expect(wait()).rejects.toMatchObject({ code: 'remote-access/denied' })
    allowState = true
    await expect(wait()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(seen).toContain('session-wait-output')
    allowOutput = true
    await expect(wait()).resolves.toMatchObject({ reason: 'idle' })
    const peer: PeerScope = { id: 'qualified-state-peer' as PeerId, ctx, principal: GUEST, interactions: 'none', signal: new AbortController().signal, dispose: async () => {} }
    const iterator = (await ctx.typertGateway.stream({ peer, namespace: 'session', method: 'observeState', args: { request: { sessionId: SHARED } } }))[Symbol.asyncIterator]()
    try {
      expect((await iterator.next()).value).toMatchObject({ active: true })
      allowState = false
      shared.inbox.append('next-turn', message('new private state'))
      await expect(iterator.next()).rejects.toMatchObject({ code: 'remote-access/denied' })
    } finally { await iterator.return?.() }
  })

  it('restricts the actual search provider corpus before searching, including call-qualified items', async () => {
    const { ctx, shared, hidden } = await harness()
    await ctx.plugin(TypertGatewayService)
    shared.session.append('user/message', message('search-token visible'), { surfaceOp: 'append' })
    hidden.session.append('user/message', message('search-token private'), { surfaceOp: 'append' })
    const privateGrant = { ...SEARCHES_SHARED, resource: { kind: 'session' as const, id: PRIVATE } }
    let allowShared = true
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [SEARCH_CALLS, SEARCHES_SHARED, privateGrant],
      qualifyCall: async request => request.resources.every(r => r.kind !== 'session' || r.id === SHARED && allowShared)
        ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' },
    })
    const provider = vi.spyOn(ctx.sessionQuery, 'searchSessions').mockResolvedValue({ items: [] })
    const invoke = () => guestCall(ctx, 'search', { request: { query: 'search-token' } })
    await expect(invoke()).resolves.toEqual({ items: [], hasMore: false })
    expect(provider).toHaveBeenCalledTimes(1)
    expect(provider.mock.calls[0]?.[0]).toMatchObject({ sessionFilters: [{ kind: 'id', values: [SHARED] }] })
    allowShared = false
    await expect(invoke()).resolves.toEqual({ items: [], hasMore: false })
    expect(provider).toHaveBeenCalledTimes(1)
  })

  it('does not treat a concrete call qualifier without an actual-cut qualifier as read admission', async () => {
    const { ctx } = await harness()
    await ctx.plugin(TypertGatewayService)
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [READS_SHARED],
      qualifyCall: async () => ({ kind: 'allow' }),
    })
    await expect(guestCall(ctx, 'projections', { request: { sessionId: SHARED } })).rejects.toMatchObject({ code: 'remote-access/denied' })
  })

  it('qualifies collection items and passive stream openings independently of the call', async () => {
    const { ctx, shared, hidden } = await harness()
    await ctx.plugin(TypertGatewayService)
    shared.inbox.append('next-turn', message('shared queue'))
    hidden.inbox.append('next-turn', message('private queue'))
    const actions = ['session/list', 'session/control', 'session/state', 'session/observeProjections', 'session/observeEvent'] as const
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [LIST_CALLS, ...[SHARED, PRIVATE].map(id => ({
        role: { name: 'test:cut', resource: 'session' as const, actions },
        resource: { kind: 'session' as const, id },
      }))],
      qualifyCall: async request => request.resources.length === 1 || request.resources.every(r => r.kind !== 'session' || r.id === SHARED)
        ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' },
      qualifyObserved: (_request, effect) => {
        const { observation } = effect as { observation: import('@deepseek-ai/dsh-session-query').SessionObservation }
        return observation.header.id === SHARED ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    expect(await guestCall(ctx, 'list', { _request: {} })).toMatchObject({ items: [{ sessionId: SHARED }] })
    await expect(guestCall(ctx, 'state', { request: { sessionId: PRIVATE } })).rejects.toMatchObject({ code: 'remote-access/denied' })
    const peer: PeerScope = { id: 'qualified-stream-peer' as PeerId, ctx, principal: GUEST, interactions: 'none', signal: new AbortController().signal, dispose: async () => {} }
    for (const method of ['observeProjections', 'observeEvent']) {
      for (const id of [SHARED, PRIVATE]) {
        const request = method === 'observeEvent' ? { address: { kind: 'session', sessionId: id } } : { sessionId: id }
        const iterator = (await ctx.typertGateway.stream({ peer, namespace: 'session', method, args: { request } }))[Symbol.asyncIterator]()
        try {
          if (id === PRIVATE) await expect(iterator.next()).rejects.toMatchObject({ code: 'remote-access/denied' })
          else expect((await iterator.next()).value).toMatchObject({ type: 'ready' })
        } finally { await iterator.return?.() }
      }
    }
  })

  it('owns the Session resource kind and its default resolver', async () => {
    const { ctx } = await harness()
    expect(() => ctx.typert.resources.register('session', { field: 'sessionId' })).toThrow(/already registered/)
  })

  it('reads the Session resource of page and follow requests from the addressed Session', async () => {
    const { ctx, controller } = await harness()
    const resource = ctx.typert.resources.get('session')
    if (resource?.resolve === undefined) throw new Error('Session resource resolver is missing')
    for (const method of ['page', 'follow']) {
      const marker = remoteMethods(controller).find(marker => marker.method === method)
      expect(marker).toBeDefined()
      expect(marker?.resources?.['session']).toBeUndefined()
    }
    const resolve = (request: unknown) => resource.resolve({ args: { request }, parameters: [{ name: 'request', wire: 'request' }] })
    expect(resolve({ address: { kind: 'session', sessionId: SHARED } })).toBe(SHARED)
    expect(resolve({ address: { kind: 'subagent', parentSessionId: SHARED, childSessionId: PRIVATE } })).toBe(PRIVATE)
  })

  it('resolves named Session IDs and first-object requests without treating unrelated strings as identities', async () => {
    const { ctx } = await harness()
    const resource = ctx.typert.resources.get('session')
    if (resource?.resolve === undefined) throw new Error('Session resource resolver is missing')
    const resolve = (args: Readonly<Record<string, unknown>>, ...names: string[]) => resource.resolve({
      args, parameters: names.map(name => ({ name, wire: name })),
    })
    expect(resolve({ sessionId: SHARED, zzz: 'other' }, 'sessionId', 'zzz')).toBe(SHARED)
    expect(resolve({ options: { sessionId: SHARED }, yyy: 'other' }, 'options', 'yyy')).toBe(SHARED)
    expect(resolve({ options: { address: { kind: 'session', sessionId: SHARED } }, xxx: 'other' }, 'options', 'xxx')).toBe(SHARED)
    expect(resolve({ options: { address: { kind: 'subagent', parentSessionId: SHARED, childSessionId: PRIVATE } } }, 'options')).toBe(PRIVATE)
    expect(resolve({ ns: SHARED, value: 'other' }, 'ns', 'value')).toBeUndefined()
    expect(resolve({ ref: SHARED, value: 'other' }, 'ref', 'value')).toBeUndefined()
    expect(resolve({ zzz: 'other', sessionId: SHARED }, 'zzz', 'sessionId')).toBe(SHARED)
    expect(resolve({ first: {}, later: { sessionId: SHARED } }, 'first', 'later')).toBeUndefined()
    expect(resolve({ count: 1, tags: [], empty: null, options: { sessionId: SHARED } }, 'count', 'tags', 'empty', 'options')).toBe(SHARED)
    expect(resolve({}, 'sessionId')).toBeUndefined()
    expect(resolve({})).toBeUndefined()
    expect(resource.resolve({ args: { target: SHARED }, parameters: [{ name: 'sessionId', wire: 'target' }] })).toBe(SHARED)
  })

  it.each(['page', 'follow'])('authorizes %s by Address and rejects coexisting Session IDs through SRC dispatch', async (method) => {
    const { ctx, shared, hidden } = await harness()
    shared.inbox.append('next-turn', message('shared history'))
    hidden.inbox.append('next-turn', message('private history'))
    await ctx.plugin(TypertGatewayService)
    guestPolicy(ctx, {
      role: { name: 'test:history-reader', resource: 'session', actions: ['session/page', 'session/follow'] },
      resource: { kind: 'session', id: SHARED },
    })
    const abort = new AbortController()
    const peer: PeerScope = { id: 'history-access-peer' as PeerId, ctx, principal: GUEST, interactions: 'answer', signal: abort.signal, dispose: async () => {} }
    const invoke = async (request: Record<string, unknown>): Promise<unknown> => {
      const call = { peer, namespace: 'session', method, args: { request }, signal: abort.signal }
      if (method === 'page') return ctx.typertGateway.invoke(call)
      const stream = (await ctx.typertGateway.stream(call))[Symbol.asyncIterator]()
      try {
        return (await stream.next()).value
      } finally {
        await stream.return?.()
      }
    }
    const request = (sessionId: SessionId) => ({ address: { kind: 'session', sessionId }, throughSeq: 0 })
    try {
      await expect(invoke(request(SHARED))).resolves.toBeDefined()
      await expect(invoke(request(PRIVATE))).rejects.toMatchObject({ code: 'remote-access/denied', details: { reason: 'no-allow' } })
      for (const target of [SHARED, PRIVATE]) {
        await expect(invoke({ ...request(target), sessionId: SHARED }))
          .rejects.toMatchObject({ code: 'remote-access/denied', details: { reason: 'resource-invalid' } })
      }
    } finally {
      abort.abort()
    }
  })

  it('lets a global role call session/list and lists only the Sessions a Session role admits', async () => {
    const { ctx, as } = await harness()
    await ctx.plugin(TypertGatewayService)
    const held = guestPolicy(ctx, LIST_CALLS, READS_SHARED)
    const rows = async (): Promise<SessionId[]> => {
      const value = await guestCall(ctx, 'list', { _request: {} }) as { readonly items: readonly { readonly sessionId: SessionId }[] }
      return value.items.map(item => item.sessionId)
    }
    await expect(rows()).resolves.toEqual([SHARED])
    // The global role admits the call, not any row.
    held.splice(0, held.length, LIST_CALLS)
    await expect(rows()).resolves.toEqual([])
    // A Session role alone does not admit the call: the global resource does not inherit from it.
    held.splice(0, held.length, READS_SHARED)
    await expect(rows()).rejects.toMatchObject({
      code: 'remote-access/denied', details: { action: 'session/list', reason: 'no-allow' },
    })
    const owner = await as(OWNER, 'list').sessionController.list({}, new AbortController().signal)
    expect(owner.items.map(item => item.sessionId).sort()).toEqual([PRIVATE, SHARED].sort())
  })

  it('returns a non-owner only the session/search hits whose Session a Session role admits', async () => {
    const { ctx, as } = await harness()
    await ctx.plugin(TypertGatewayService)
    guestPolicy(ctx, SEARCH_CALLS, SEARCHES_SHARED)
    const hits: SessionSearchValue = {
      items: [{ sessionId: PRIVATE, snippet: 'private hit' }, { sessionId: SHARED, snippet: 'shared hit' }],
      hasMore: true,
    }
    vi.spyOn(ApiSessionList.prototype, 'search').mockImplementation(async (_query, _signal, permits) => {
      if (permits === undefined) return hits
      const items = []
      for (const item of hits.items) if (await permits(item.sessionId)) items.push(item)
      return { items, hasMore: false }
    })
    await expect(guestCall(ctx, 'search', { request: { query: 'hit' } })).resolves.toEqual({
      items: [{ sessionId: SHARED, snippet: 'shared hit' }],
      hasMore: false,
    })
    await expect(as(OWNER, 'search').sessionController.search({ query: 'hit' }, new AbortController().signal)).resolves.toEqual(hits)
  })

  it('filters session/control baselines and projection frames for a non-owner', async () => {
    const { ctx, shared, hidden, as } = await harness()
    guestPolicy(ctx, LIST_CALLS, READS_SHARED)
    const abort = new AbortController()
    const guest = as(GUEST, 'control').sessionController.control(abort.signal)[Symbol.asyncIterator]()
    const owner = as(OWNER, 'control').sessionController.control(abort.signal)[Symbol.asyncIterator]()
    const baselineSessions = async (iterator: AsyncIterator<SessionControlFrame>): Promise<string[]> => {
      const next = await iterator.next()
      if (next.done === true || next.value.type !== 'baseline') throw new Error('control stream opened without a baseline')
      return Object.keys(next.value.value.projections).sort()
    }
    expect(await baselineSessions(guest)).toEqual([SHARED])
    expect(await baselineSessions(owner)).toEqual([PRIVATE, SHARED].sort())

    hidden.inbox.append('next-turn', message('private work'))
    shared.inbox.append('next-turn', message('shared work'))
    const projected = async (iterator: AsyncIterator<SessionControlFrame>): Promise<SessionId> => {
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) throw new Error('control stream ended')
        if (next.value.type === 'projection' && next.value.changes.some(change => change.key === 'inbox')) return next.value.sessionId
      }
    }
    // The owner sees the private Session's frame first; the guest's first Inbox frame is the shared one.
    expect(await projected(owner)).toBe(PRIVATE)
    expect(await projected(guest)).toBe(SHARED)
    abort.abort()
    await Promise.all([guest.return?.(), owner.return?.()])
  })

  it('records a non-owner caller on the prompt source and leaves owner sources unchanged', async () => {
    const { ctx, shared, as } = await harness()
    guestPolicy(ctx, { role: { name: 'test:prompt', resource: 'session', actions: ['session/prompt'] }, resource: { kind: 'session', id: SHARED } })
    const signal = new AbortController().signal
    const prompt = (principal: Principal, requestId: string) => as(principal, 'prompt').sessionController.prompt({
      sessionId: SHARED,
      requestId: requestId as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: `from ${principal.kind}` }],
    }, signal)
    await expect(prompt(GUEST, 'guest-1')).resolves.toEqual({ accepted: true })
    await expect(prompt(OWNER, 'owner-1')).resolves.toEqual({ accepted: true })
    // The durable Inbox splice records each accepted message with its source. This
    // harness routes no model, so each prompt's Turn fails and returns it, logging
    // the same source again; the first insertion of each is the acceptance.
    const logged = shared.session.snapshotEvents()
      .flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted.map(item => item.source) : [])
      .filter((source, index, all) => all.findIndex(other => JSON.stringify(other) === JSON.stringify(source)) === index)
    expect(logged).toEqual([
      { kind: 'user', rpcId: 'guest-1', principal: GUEST, requestProof: expect.stringMatching(/^v1:[a-f0-9]{64}$/) as string },
      { kind: 'user', rpcId: 'owner-1', requestProof: expect.stringMatching(/^v1:[a-f0-9]{64}$/) as string },
    ])
  })

  it('requires a durable image occurrence in the authorized Session, including queued input, and rechecks revocation', async () => {
    const { ctx, shared, hidden, as } = await harness()
    await ctx.plugin(TypertGatewayService)
    const bindings = guestPolicy(ctx)
    const ref = {
      attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`),
      mediaType: 'image/png' as const, bytes: 2, width: 1, height: 1,
    }
    const queued = { ...ref, attachmentId: brandString<AttachmentId>(`sha256:${'cd'.repeat(32)}`) }
    const absent = { ...ref, attachmentId: brandString<AttachmentId>(`sha256:${'ef'.repeat(32)}`) }
    hidden.session.append('user/message', createUserMessage({
      content: [{ type: 'image', attachment: ref }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const readImage = vi.fn(async (attachment: typeof ref) => ({ ref: attachment, data: Uint8Array.of(1, 2) }))
    ctx.attachments.readImage = readImage
    const read = (sessionId: SessionId, attachment = ref): Promise<unknown> => guestCall(ctx, 'attachment', {
      request: { sessionId, attachment },
    })
    await expect(read(SHARED)).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(readImage).not.toHaveBeenCalled()
    const role = { name: 'test:attachment-reader', resource: 'session', actions: ['session/attachment'] } as const
    bindings.push({ role, resource: { kind: 'session', id: SHARED } })
    await expect(read(SHARED)).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(read(PRIVATE)).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(read(SHARED, absent)).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(readImage).not.toHaveBeenCalled()
    shared.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'image', attachment: queued }], source: { kind: 'user' },
    }))
    await expect(read(SHARED, queued)).resolves.toEqual({ attachment: queued, data: 'AQI=' })
    shared.session.append('user/message', createUserMessage({
      content: [{ type: 'image', attachment: ref }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(read(SHARED)).resolves.toEqual({ attachment: ref, data: 'AQI=' })
    bindings.push({ role, resource: { kind: 'session', id: brandString<SessionId>('absent-session') } })
    await expect(read(brandString<SessionId>('absent-session'))).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(readImage).toHaveBeenCalledTimes(2)
    readImage.mockImplementationOnce(async (attachment) => {
      bindings.splice(0)
      return { ref: attachment, data: Uint8Array.of(1, 2) }
    })
    await expect(read(SHARED)).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(as(OWNER, 'attachment').sessionController.attachment({ sessionId: SHARED, attachment: absent }))
      .resolves.toEqual({ attachment: absent, data: 'AQI=' })
  })

  it('requires observed admission before reading and returning an image for a qualified policy', async () => {
    const { ctx, shared } = await harness()
    await ctx.plugin(TypertGatewayService)
    const ref = {
      attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`),
      mediaType: 'image/png' as const, bytes: 2, width: 1, height: 1,
    }
    shared.session.append('user/message', createUserMessage({
      content: [{ type: 'image', attachment: ref }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    let eligible = false
    const observed = vi.fn((_request, effect: unknown) => {
      const cut = effect as { kind: string; observation: { header: Agent['session']['header']; source: string } }
      return eligible && cut.kind === 'session-image-read' && cut.observation.header === shared.session.header
        && cut.observation.source === 'live' ? { kind: 'allow' as const } : { kind: 'deny' as const, reason: 'no-allow' }
    })
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [{
        role: { name: 'test:qualified-image-reader', resource: 'session', actions: ['session/attachment'] },
        resource: { kind: 'session', id: SHARED },
      }],
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: observed,
    })
    const readImage = vi.fn(async () => ({ ref, data: Uint8Array.of(1, 2) }))
    ctx.attachments.readImage = readImage
    const read = () => guestCall(ctx, 'attachment', { request: { sessionId: SHARED, attachment: ref } })
    await expect(read()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(readImage).not.toHaveBeenCalled()
    eligible = true
    await expect(read()).resolves.toEqual({ attachment: ref, data: 'AQI=' })
    expect(readImage).toHaveBeenCalledTimes(1)
    expect(observed).toHaveBeenCalledTimes(3)
    readImage.mockImplementationOnce(async () => {
      eligible = false
      return { ref, data: Uint8Array.of(1, 2) }
    })
    await expect(read()).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(readImage).toHaveBeenCalledTimes(2)
    expect(observed).toHaveBeenCalledTimes(5)
  })

  it('does not disclose a new projection frame to an already-open stream after its Session grant is revoked', async () => {
    const { ctx, shared } = await harness()
    await ctx.plugin(TypertGatewayService)
    const held = guestPolicy(ctx, {
      role: { name: 'test:projection-observer', resource: 'session', actions: ['session/observeProjections'] },
      resource: { kind: 'session', id: SHARED },
    })
    const abort = new AbortController()
    const peer: PeerScope = { id: 'projection-access-peer' as PeerId, ctx, principal: GUEST, interactions: 'none', signal: abort.signal, dispose: async () => {} }
    const stream = (await ctx.typertGateway.stream({ peer, namespace: 'session', method: 'observeProjections',
      args: { request: { sessionId: SHARED } }, signal: abort.signal }))[Symbol.asyncIterator]()
    try {
      expect((await stream.next()).value).toMatchObject({ type: 'ready' })
      shared.inbox.append('next-turn', message('permitted work'))
      expect((await stream.next()).done).toBe(false)
      const pending = stream.next()
      held.splice(0)
      ctx.remoteAccess.invalidate(GUEST)
      shared.inbox.append('next-turn', message('work after revocation'))
      await expect(pending).rejects.toMatchObject({ code: 'remote-access/denied' })
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })

  it('lets a non-owner read projections only in a Session its Session role names', async () => {
    const { ctx } = await harness()
    await ctx.plugin(TypertGatewayService)
    guestPolicy(ctx, READS_SHARED)
    const projections = (sessionId: SessionId): Promise<unknown> => guestCall(ctx, 'projections', { request: { sessionId } })
    await expect(projections(SHARED)).resolves.toMatchObject({ kind: 'sequenced' })
    await expect(projections(PRIVATE)).rejects.toMatchObject({
      code: 'remote-access/denied', details: { action: 'session/projections', reason: 'no-allow' },
    })
  })
})
