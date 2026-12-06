/** Session creation, blank-Session reuse, and Agent preset identity through `session.create`. */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Agent, AgentFactory, AgentOptions } from '@deepseek-ai/dsh-agent'
import { createLiveSession, prepareStoredSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { buildSessionHeader, SESSION_FORMAT_VERSION, type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import { RemoteError, type PeerId, type Principal, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteAccessBinding } from '@deepseek-ai/dsh-api-remote-access'
import type { SessionCreateRequest, SessionCreateValue, SessionForkRequest, SessionForkValue } from '../src/types.ts'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionTestRemote, mountTestPersistence, storeSession } from './test-remote.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

/** Booted contexts and their temp roots, torn down after each test. */
const contexts: Context[] = []
const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function stubAgent(session: Session): Agent {
  return { id: session.id, session, status: 'idle' } as unknown as Agent
}

/** A Session stored through the backend before the controller mounts, until an Agent resumes it. */
interface StoredSession {
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
}

interface HarnessOptions {
  /** Declared presets; the first is the default. Omitted, no roster is composed. */
  readonly presets?: readonly string[]
  readonly gateway?: boolean
  readonly reserveInitialSystemHeadPresets?: string[]
  /** Stored Sessions keyed by id. */
  readonly stored?: ReadonlyMap<SessionId, StoredSession>
  /** Stored Sessions whose writer another owner holds. */
  readonly held?: ReadonlySet<SessionId>
  /** Stored Sessions another resume in this process publishes while this one waits for the writer. */
  readonly publishedByOtherResume?: ReadonlySet<SessionId>
  /** Stored Sessions whose storage fails to open for writing. */
  readonly unreadable?: ReadonlySet<SessionId>
  /** Events another Host appends to the stored log between the observation and the resume. */
  readonly writtenSinceObservation?: ReadonlyMap<SessionId, readonly SessionEvent[]>
  /** Live Sessions whose preset switch the roster refuses as already started. */
  readonly locked?: ReadonlySet<SessionId>
  /** Declared presets whose activation failed. */
  readonly broken?: ReadonlySet<string>
  /** Requested presets whose resolution waits for the paired promise. */
  readonly resolving?: ReadonlyMap<string, Promise<void>>
  readonly mounting?: ReadonlyMap<string, Promise<void>>
  /** Workspace placement served to `workspaceId` requests. */
  readonly workspace?: { readonly members: readonly SessionId[]; readonly archived: readonly SessionId[] }
}

const WORKSPACE = 'workspace-1' as WorkspaceId

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'preset-create-test': { readonly kind: 'preset-create-test'; readonly id: string }
  }
}

function restrictedCreate(ctx: Context, ...bindings: RemoteAccessBinding[]) {
  const principal: Principal = { kind: 'preset-create-test', id: 'guest' }
  const signal = new AbortController().signal
  const held = [...bindings]
  const release = ctx.remoteAccess.registerPolicy('preset-create-test', { bindings: () => held })
  const create = (request: SessionCreateRequest) => {
    const invocation: RemoteInvocation = {
      request: { namespace: 'session', method: 'create', args: { request } },
      service: 'sessionController',
      peer: { id: 'preset-create-test' as PeerId, ctx, principal, interactions: 'none', signal, dispose: async () => {} },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    if (ctx.get('typertGateway') !== undefined) {
      return ctx.typertGateway.invoke({ ...invocation.request, peer: invocation.peer, signal }) as Promise<SessionCreateValue>
    }
    return ctx.extend({ invocation }).sessionController.create(request)
  }
  const fork = (request: SessionForkRequest) => ctx.typertGateway.invoke({
    namespace: 'session', method: 'fork', args: { request }, signal,
    peer: { id: 'preset-create-test' as PeerId, ctx, principal, interactions: 'none', signal, dispose: async () => {} },
  }) as Promise<SessionForkValue>
  return { held, create, fork, release }
}

const createGlobal: RemoteAccessBinding = {
  role: { name: 'create-global', resource: 'global', actions: ['session/create'] }, resource: { kind: 'global' },
}
const createPreset = (id: string): RemoteAccessBinding => ({
  role: { name: 'create-preset', resource: 'agentPreset', actions: ['session/create'] }, resource: { kind: 'agentPreset', id },
})
const createSession = (id: SessionId): RemoteAccessBinding => ({
  role: { name: 'create-session', resource: 'session', actions: ['session/create'] }, resource: { kind: 'session', id },
})
const denied = { code: 'remote-access/denied' }

async function harness(options: HarnessOptions = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-')))
  tempDirs.push(cwd)
  const ctx = new Context()
  contexts.push(ctx)
  if (options.gateway) await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await mountTestPersistence(ctx)
  const preset = await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  const presets = options.presets
  const selections: { sessionId: SessionId; agentPreset: string }[] = []
  const resumed: SessionId[] = []
  if (presets !== undefined) {
    const known = (id?: string): string => {
      const wanted = id ?? presets[0] ?? ''
      if (!presets.includes(wanted)) {
        throw new RemoteError('agent-preset/not-found', `Unknown agent preset: ${wanted}`, {
          agentPreset: wanted, available: [...presets],
        })
      }
      return wanted
    }
    const usable = (id?: string): string => {
      const wanted = known(id)
      if (options.broken?.has(wanted) === true) {
        throw new RemoteError('agent-preset/invalid', 'activation failed', { agentPreset: wanted, reason: 'activation failed' })
      }
      return wanted
    }
    const select = async (agent: Agent, agentPreset: string, admit?: () => void) => {
      admit?.()
      usable(agentPreset)
      if (options.locked?.has(agent.id) === true) {
        throw new RemoteError('agent-preset/locked', 'This session has already started', { sessionId: agent.id, agentPreset })
      }
      admit?.()
      selections.push({ sessionId: agent.id, agentPreset })
      agent.session.append('agent-preset/selected', { agentPreset })
      return agentPreset
    }
    ctx.provide('agentPresets', {
      defaultId: presets[0],
      presetForSession: (session: Session) => preset.stateOf(session),
      resolve: (id?: string) => Promise.resolve(id === undefined ? undefined : options.resolving?.get(id))
        .then(() => {
          const wanted = known(id)
          return { id: wanted, ...options.broken?.has(wanted) === true ? { broken: 'activation failed' } : {} }
        }),
      mount: (_ctx: Context, id?: string) => Promise.resolve(id === undefined ? undefined : options.mounting?.get(id))
        .then(() => ({ id: usable(id) })),
      select,
      selectWithAdmission: select,
    } as never)
  }
  for (const record of options.stored?.values() ?? []) await storeSession(ctx, record.header, record.events)
  const { members, archived } = options.workspace ?? { members: [], archived: [] }
  const workspace = { id: WORKSPACE, path: cwd, sessionIds: members, attachSession: () => Promise.resolve() }
  ctx.provide('workspaceRegistry', {
    get: (id: WorkspaceId) => id === WORKSPACE ? workspace : undefined,
    list: () => [workspace],
    archivedSessionIds: archived,
  } as never)

  /** Enter the Session for setup, then announce creation as the Agent factory does; disposal releases its data. */
  const publish = async (
    session: Session,
    data: SessionData,
    setup: Parameters<AgentFactory['createAgent']>[1]['setup'],
    agentOptions?: AgentOptions,
  ): Promise<{ agent: Agent; dispose: () => Promise<void> }> => {
    const agent = stubAgent(session)
    ;(agent as { ctx?: Context }).ctx = ctx
    ;(agent as { options?: AgentOptions }).options = agentOptions ?? {}
    const detach = ctx.effect(() => ctx.sessions.enter(session))
    try {
      ctx.sessions.announce(session)
      const commit = await setup?.(ctx, agent)
      commit?.commit()
      const unregister = await ctx.agents.register(agent)
      return { agent, dispose: async () => { await unregister(); await detach(); await data.close() } }
    } catch (error) {
      await detach()
      await data.close()
      throw error
    }
  }
  /** Open the stored log for write on the mounted provider and construct its Session as a resume does. */
  const reopen = async (id: SessionId): Promise<{ session: Session; data: SessionData }> => {
    const data = await ctx.sessionData.open(id, { mode: 'write' })
    const session = prepareStoredSession(ctx, data, { mode: 'restore' })
    await data.flush()
    return { session, data }
  }
  const factory: AgentFactory = {
    async createAgent(_ownerCtx, create) {
      const data = await ctx.sessionData.create(buildSessionHeader(create.sessionId, create.meta === undefined ? {} : create.meta))
      const session = prepareStoredSession(ctx, data, { mode: 'create' })
      await data.flush()
      return publish(session, data, create.setup, create.agentOptions)
    },
    async resume(_ownerCtx, resume) {
      const id = resume.resumeSessionId
      if (options.held?.has(id) === true) {
        throw Object.assign(new Error(`session "${id}" is written by another owner`), { name: 'SessionAlreadyOwnedError' })
      }
      if (options.unreadable?.has(id) === true) {
        throw new Error(`test persistence cannot open Session "${id}" for writing`)
      }
      if (options.publishedByOtherResume?.has(id) === true) {
        const other = await reopen(id)
        await publish(other.session, other.data, undefined)
        throw Object.assign(new Error(`session "${id}" is written by this process`), { name: 'SessionAlreadyOwnedError' })
      }
      const written = options.writtenSinceObservation?.get(id)
      if (written !== undefined) {
        const writer = await ctx.sessionPersistence.open(id, 'write')
        try {
          await writer.append(written)
          await writer.flush()
        } finally {
          await writer.close()
        }
      }
      resumed.push(id)
      const { session, data } = await reopen(id)
      return publish(session, data, resume.setup, resume.agentOptions)
    },
    async createFromData(_ownerCtx, data, options) {
      const session = prepareStoredSession(ctx, data, { mode: options.mode })
      await data.flush()
      return publish(session, data, options.setup, options.agentOptions)
    },
  }
  ctx.agents.setFactory(factory)
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd,
    ...options.reserveInitialSystemHeadPresets === undefined
      ? {} : { reserveInitialSystemHeadPresets: options.reserveInitialSystemHeadPresets },
  })
  if (options.gateway) await ctx.plugin(TypertGatewayService)
  const presetOf = (id: SessionId): string | null | undefined => {
    const session = ctx.sessions.get(id)
    return session === undefined ? undefined : preset.stateOf(session)
  }
  const selectedEvents = (id: SessionId): unknown[] => {
    const session = ctx.sessions.get(id)
    return session === undefined ? [] : session.snapshotEvents()
      .filter(event => event.type === 'agent-preset/selected')
      .map(event => event.data)
  }
  return { ctx, remote, cwd, selections, resumed, presetOf, selectedEvents }
}

function storedHeader(id: SessionId, cwd: string, extra: Partial<SessionHeader> = {}): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: false, cwd, ...extra }
}

function modelSelection(seq: number): SessionEvent {
  return { type: 'model/selection', seq: SessionSeq(seq), time: 1, data: { provider: 'test', model: 'test-model' } }
}

function presetSelection(seq: number, agentPreset: string): SessionEvent {
  return { type: 'agent-preset/selected', seq: SessionSeq(seq), time: 1, data: { agentPreset } }
}

function completedTurn(seq: number): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(seq), time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: SessionSeq(seq + 1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

describe('session.fork admission', () => {
  it('rechecks the inherited preset after async resolution and before any fork identity is created', async () => {
    const id = brandString<SessionId>('restricted-fork-revoked')
    const resolving = new Map<string, Promise<void>>()
    const { ctx, remote } = await harness({ gateway: true, presets: ['standard'], resolving })
    await remote.create({ sessionId: id })
    const source = ctx.sessions.get(id)!
    source.append('turn/start', { turn: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const before = source.snapshotEvents()
    const waiting = Promise.withResolvers<undefined>()
    const enteredResolution = Promise.withResolvers<undefined>()
    resolving.set('standard', waiting.promise)
    const resolve = ctx.agentPresets.resolve.bind(ctx.agentPresets)
    vi.spyOn(ctx.agentPresets, 'resolve').mockImplementation(async id => { enteredResolution.resolve(undefined); return resolve(id) })
    const { fork, held } = restrictedCreate(ctx,
      { role: { name: 'fork-source', resource: 'session', actions: ['session/fork'] }, resource: { kind: 'session', id } },
      { role: { name: 'fork-global', resource: 'global', actions: ['session/fork'] }, resource: { kind: 'global' } },
      { role: { name: 'fork-preset', resource: 'agentPreset', actions: ['session/fork'] },
        resource: { kind: 'agentPreset', id: 'standard' } },
    )
    const pending = fork({ sessionId: id })
    await enteredResolution.promise
    held.splice(2)
    waiting.resolve(undefined)
    await expect(pending).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(1)
    expect(source.snapshotEvents()).toEqual(before)
  })

  it('requires separate source, global and inherited preset grants before creating a fork', async () => {
    const id = brandString<SessionId>('restricted-fork')
    const { ctx, remote, presetOf } = await harness({ gateway: true, presets: ['standard', 'internal'] })
    await remote.create({ sessionId: id, agentPreset: 'internal' })
    const source = ctx.sessions.get(id)!
    source.append('turn/start', { turn: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const before = source.snapshotEvents()
    const sourceGrant: RemoteAccessBinding = {
      role: { name: 'fork-source', resource: 'session', actions: ['session/fork'] }, resource: { kind: 'session', id },
    }
    const globalGrant: RemoteAccessBinding = {
      role: { name: 'fork-global', resource: 'global', actions: ['session/fork'] }, resource: { kind: 'global' },
    }
    const presetGrant = (id: string): RemoteAccessBinding => ({
      role: { name: 'fork-preset', resource: 'agentPreset', actions: ['session/fork'] }, resource: { kind: 'agentPreset', id },
    })
    const { fork, held } = restrictedCreate(ctx, sourceGrant)
    await expect(fork({ sessionId: id })).rejects.toMatchObject(denied)
    held.push(globalGrant, presetGrant('standard'))
    await expect(fork({ sessionId: id })).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(1)
    expect(source.snapshotEvents()).toEqual(before)
    held.push(presetGrant('internal'))
    const child = await fork({ sessionId: id })
    expect(child.sessionId).not.toBe(id)
    expect(presetOf(child.sessionId)).toBe('internal')
    expect(ctx.agents.list()).toHaveLength(2)
    expect(source.snapshotEvents()).toEqual(before)
    held.splice(0)
    await expect(fork({ sessionId: id })).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(2)
  })
})

describe('session.create Agent preset identity', () => {
  it('qualifies concrete placement, mint, publication, and same-preset live reuse separately', async () => {
    const { ctx, cwd, remote } = await harness({ gateway: true, presets: ['standard', 'public-other'] })
    const source = brandString<SessionId>('qualified-blank')
    await remote.create({ sessionId: source })
    const { create, held, release } = restrictedCreate(ctx, createGlobal, createPreset('standard'), createSession(source))
    release()
    let mint = false
    let publish = false
    let reuse = false
    const effects: string[] = []
    ctx.remoteAccess.registerPolicy('preset-create-test', {
      bindings: () => held,
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: (request, value) => {
        const effect = value as {
          kind: string
          cwd: string
          agentPreset: string
          session?: Session
          sessionId?: SessionId
          source?: string
        }
        effects.push(effect.kind)
        if (effect.cwd !== cwd || effect.agentPreset !== 'standard') return { kind: 'deny', reason: 'no-allow' }
        if (effect.kind === 'session-create-mint' && request.resources[0]?.kind === 'global'
          && effect.sessionId !== source && ctx.sessions.get(effect.sessionId!) === undefined && mint) return { kind: 'allow' }
        if (effect.kind === 'session-create-publish' && effect.source === 'mint'
          && effect.session !== undefined && ctx.sessions.get(effect.session.id) === effect.session
          && ctx.agents.get(effect.session.id) === undefined && publish) return { kind: 'allow' }
        if (effect.kind === 'session-create-reuse' && effect.source === 'live'
          && effect.session === ctx.sessions.get(source) && reuse) return { kind: 'allow' }
        return { kind: 'deny', reason: 'no-allow' }
      },
    })
    await expect(create({})).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(1)
    mint = true
    await expect(create({})).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(1)
    publish = true
    await expect(create({})).resolves.toMatchObject({ agentPreset: 'standard' })
    expect(ctx.agents.list()).toHaveLength(2)
    const before = ctx.sessions.get(source)!.snapshotEvents()
    await expect(create({ sessionId: source })).rejects.toMatchObject(denied)
    reuse = true
    await expect(create({ sessionId: source })).resolves.toMatchObject({ sessionId: source, agentPreset: 'standard' })
    expect(ctx.sessions.get(source)!.snapshotEvents()).toEqual(before)
    expect(effects).toEqual(expect.arrayContaining(['session-create-mint', 'session-create-publish', 'session-create-reuse']))
    expect(ctx.agents.list()).toHaveLength(2)
  })

  it('enforces independent create and select resources through actual Gateway dispatch', async () => {
    const id = brandString<SessionId>('gateway-create-blank')
    const { ctx, remote, presetOf, selections } = await harness({ gateway: true, presets: ['standard', 'public-other', 'internal'] })
    await remote.create({ sessionId: id })
    const { create, held } = restrictedCreate(ctx, createGlobal)
    await expect(create({})).rejects.toMatchObject(denied)
    await expect(create({ agentPreset: 'internal' })).rejects.toMatchObject(denied)
    held.push(createPreset('standard'), createPreset('public-other'))
    await expect(create({})).resolves.toMatchObject({ agentPreset: 'standard' })
    await expect(create({ sessionId: id, agentPreset: 'public-other' })).rejects.toMatchObject(denied)
    held.push(createSession(id))
    const fallback = await create({ sessionId: id, agentPreset: 'public-other' })
    expect(fallback.sessionId).not.toBe(id)
    expect(presetOf(id)).toBe('standard')
    expect(selections).toEqual([])
    held.push(
      { role: { name: 'select-session', resource: 'session', actions: ['agentPresets/select'] }, resource: { kind: 'session', id } },
      { role: { name: 'select-preset', resource: 'agentPreset', actions: ['agentPresets/select'] },
        resource: { kind: 'agentPreset', id: 'public-other' } },
    )
    await expect(create({ sessionId: id, agentPreset: 'public-other' })).resolves.toMatchObject({
      sessionId: id, agentPreset: 'public-other',
    })
    expect(selections).toEqual([{ sessionId: id, agentPreset: 'public-other' }])
    held.splice(0)
    await expect(create({ sessionId: id, agentPreset: 'public-other' })).rejects.toMatchObject(denied)
  })

  it('requires exact preset permission for explicit and default creation, and hides unavailable declarations', async () => {
    const { ctx } = await harness({ presets: ['standard', 'internal', 'broken'], broken: new Set(['broken']) })
    const { create, held } = restrictedCreate(ctx, createGlobal)
    await expect(create({})).rejects.toMatchObject(denied)
    await expect(create({ agentPreset: 'internal' })).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(0)
    held.push(createPreset('standard'), createPreset('missing'), createPreset('broken'))
    await expect(create({ agentPreset: 'missing' })).rejects.toMatchObject(denied)
    await expect(create({ agentPreset: 'broken' })).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(0)
    await expect(create({})).resolves.toMatchObject({ agentPreset: 'standard' })
    expect(ctx.agents.list()).toHaveLength(1)
  })

  it('requires global creation independently of a named Session grant, including fallback minting', async () => {
    const id = brandString<SessionId>('restricted-named')
    const { ctx, remote } = await harness({ presets: ['standard'] })
    const { create, held } = restrictedCreate(ctx, createPreset('standard'), createSession(id))
    await expect(create({ sessionId: id })).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(0)
    await remote.create({ sessionId: id })
    await expect(create({ sessionId: id })).resolves.toMatchObject({ sessionId: id, agentPreset: 'standard' })
    ctx.sessions.get(id)!.append('turn/start', { turn: 1 })
    ctx.sessions.get(id)!.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await expect(create({ sessionId: id })).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(1)
    held.push(createGlobal)
    const minted = await create({ sessionId: id })
    expect(minted.sessionId).not.toBe(id)
    expect(ctx.agents.list()).toHaveLength(2)
  })

  it('does not transfer creation permission into changing an existing blank preset', async () => {
    const id = brandString<SessionId>('restricted-blank')
    const { ctx, remote, selections, presetOf } = await harness({ presets: ['standard', 'public-other'] })
    await remote.create({ sessionId: id })
    const { create, held } = restrictedCreate(ctx, createPreset('public-other'), createSession(id), createGlobal)
    const minted = await create({ sessionId: id, agentPreset: 'public-other' })
    expect(minted.sessionId).not.toBe(id)
    expect(presetOf(id)).toBe('standard')
    expect(selections).toEqual([])
    held.push(
      { role: { name: 'select-session', resource: 'session', actions: ['agentPresets/select'] }, resource: { kind: 'session', id } },
      { role: { name: 'select-preset', resource: 'agentPreset', actions: ['agentPresets/select'] },
        resource: { kind: 'agentPreset', id: 'public-other' } },
    )
    await expect(create({ sessionId: id, agentPreset: 'public-other' })).resolves.toMatchObject({
      sessionId: id, agentPreset: 'public-other',
    })
    expect(selections).toEqual([{ sessionId: id, agentPreset: 'public-other' }])
  })

  it('rechecks permission after asynchronous preset resolution and before the create effect', async () => {
    const waiting = Promise.withResolvers<undefined>()
    const { ctx } = await harness({ presets: ['standard'], resolving: new Map([['standard', waiting.promise]]) })
    const { create, held } = restrictedCreate(ctx, createGlobal, createPreset('standard'))
    const pending = create({ agentPreset: 'standard' })
    await Promise.resolve()
    held.splice(1)
    waiting.resolve(undefined)
    await expect(pending).rejects.toMatchObject(denied)
    expect(ctx.agents.list()).toHaveLength(0)
  })

  it('does not disclose a declaration failure that occurs after its healthy resolution', async () => {
    const waiting = Promise.withResolvers<undefined>()
    const { ctx } = await harness({ presets: ['standard'], mounting: new Map([['standard', waiting.promise]]) })
    const { create } = restrictedCreate(ctx, createGlobal, createPreset('standard'))
    const pending = create({ agentPreset: 'standard' })
    const failure = expect(pending).rejects.toMatchObject(denied)
    // The mount promise is also consumed here until the Agent setup reaches it.
    void waiting.promise.catch(() => {})
    waiting.reject(new RemoteError('agent-preset/invalid', 'private activation diagnostic', {
      agentPreset: 'standard', reason: 'private activation diagnostic',
    }))
    await failure
    expect(ctx.agents.list()).toHaveLength(0)
  })

  it('keeps a cold blank identity unchanged without independent select permission', async () => {
    const id = brandString<SessionId>('restricted-cold')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-cold-')))
    tempDirs.push(cwd)
    const { ctx, resumed, presetOf } = await harness({
      presets: ['standard', 'public-other'],
      stored: new Map([[id, { header: storedHeader(id, cwd, { agentPreset: 'standard' }), events: [] }]]),
    })
    const { create, held } = restrictedCreate(ctx, createGlobal, createSession(id), createPreset('public-other'))
    const minted = await create({ sessionId: id, cwd, agentPreset: 'public-other' })
    expect(minted.sessionId).not.toBe(id)
    expect(resumed).toEqual([])
    expect(ctx.sessions.get(id)).toBeUndefined()
    held.push(
      { role: { name: 'select-session', resource: 'session', actions: ['agentPresets/select'] }, resource: { kind: 'session', id } },
      { role: { name: 'select-preset', resource: 'agentPreset', actions: ['agentPresets/select'] },
        resource: { kind: 'agentPreset', id: 'public-other' } },
    )
    await expect(create({ sessionId: id, cwd, agentPreset: 'public-other' })).resolves.toMatchObject({
      sessionId: id, agentPreset: 'public-other',
    })
    expect(resumed).toEqual([id])
    expect(presetOf(id)).toBe('public-other')
  })

  it('rechecks a cold blank preset under the writer when its recorded selection changed after observation', async () => {
    const id = brandString<SessionId>('restricted-cold-race')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-cold-race-')))
    tempDirs.push(cwd)
    const { ctx, resumed } = await harness({
      presets: ['standard', 'internal'],
      stored: new Map([[id, { header: storedHeader(id, cwd, { agentPreset: 'standard' }), events: [] }]]),
      writtenSinceObservation: new Map([[id, [presetSelection(0, 'internal')]]]),
    })
    const { create } = restrictedCreate(ctx, createSession(id), createPreset('standard'))
    await expect(create({ sessionId: id, cwd })).rejects.toMatchObject(denied)
    expect(resumed).toEqual([id])
    expect(ctx.agents.list()).toHaveLength(0)
    expect(ctx.sessions.get(id)).toBeUndefined()
  })

  it('uses the host-owned protected-head preset policy and follows blank preset switches in either direction', async () => {
    const { ctx, remote } = await harness({ presets: ['standard', 'surface'], reserveInitialSystemHeadPresets: ['surface'] })
    const id = brandString<SessionId>('head-policy')
    await remote.create({ sessionId: id })
    const live = ctx.agents.get(id)!
    expect(live.options.reserveInitialSystemHead).not.toBe(true)
    await ctx.get('agentPresets')!.select(live, 'surface')
    expect(live.options.reserveInitialSystemHead).toBe(true)
    await ctx.get('agentPresets')!.select(live, 'standard')
    expect(live.options.reserveInitialSystemHead).not.toBe(true)
    const reused = await remote.create({ sessionId: id, agentPreset: 'surface' })
    expect(reused).toMatchObject({ ok: true, value: { sessionId: id, agentPreset: 'surface' } })
    expect(live.options.reserveInitialSystemHead).toBe(true)
  })

  it('records the canonical spelling of the requested project directory', async () => {
    const { ctx, remote, cwd } = await harness({ presets: ['standard'] })
    await ctx.plugin(LocalFileSystem, { cwd })
    const real = join(cwd, 'real')
    const link = join(cwd, 'link')
    mkdirSync(real)
    // Directory alias on Windows without requiring SeCreateSymbolicLinkPrivilege.
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
    await remote.create({ sessionId: brandString<SessionId>('canonical'), cwd: link })
    // The filesystem canonicalizes with native semantics, which also expands Windows short names.
    expect(ctx.agents.get(brandString<SessionId>('canonical'))?.session.header.cwd).toBe(realpathSync.native(real))
    // The same request names that Session again; another directory does not, whether or not it exists.
    expect(await remote.create({ sessionId: brandString<SessionId>('canonical'), cwd: link }))
      .toMatchObject({ ok: true, value: { sessionId: 'canonical' } })
    expect(await remote.create({ sessionId: brandString<SessionId>('canonical'), cwd: join(cwd, 'missing') }))
      .toMatchObject({ ok: false, error: { code: 'session/conflict', details: { existingCwd: realpathSync.native(real) } } })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual(['canonical'])
  })

  it('records the requested preset on the Session header', async () => {
    const { ctx, remote } = await harness({ presets: ['standard', 'minimal'] })

    const created = await remote.create({ sessionId: brandString<SessionId>('s1'), agentPreset: 'minimal' })

    expect(created.ok).toBe(true)
    expect(ctx.sessions.get(brandString<SessionId>('s1'))?.header.agentPreset).toBe('minimal')
  })

  it('records the roster default when the caller names no preset', async () => {
    const { ctx, remote } = await harness({ presets: ['standard', 'minimal'] })

    await remote.create({ sessionId: brandString<SessionId>('s2') })

    expect(ctx.sessions.get(brandString<SessionId>('s2'))?.header.agentPreset).toBe('standard')
  })

  it('rejects an unknown preset', async () => {
    const { remote } = await harness({ presets: ['standard'] })

    const response = await remote.create({ sessionId: brandString<SessionId>('s3'), agentPreset: 'nope' })

    expect(response).toMatchObject({ ok: false, error: { code: 'agent-preset/not-found' } })
  })

  it('leaves the header preset-less when no roster is composed', async () => {
    const { ctx, remote } = await harness()

    await remote.create({ sessionId: brandString<SessionId>('s6') })

    expect(ctx.sessions.get(brandString<SessionId>('s6'))?.header.agentPreset).toBeUndefined()
  })
})

describe('session.create reuse of a live blank Session', () => {
  it('recomposes a blank Session under the default when the caller names no preset', async () => {
    const { remote, selections, presetOf } = await harness({ presets: ['standard', 'minimal'] })
    await remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'minimal' })

    const reused = await remote.create({ sessionId: brandString<SessionId>('draft') })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'draft', agentPreset: 'standard' } })
    expect(selections).toEqual([{ sessionId: 'draft', agentPreset: 'standard' }])
    expect(presetOf(brandString<SessionId>('draft'))).toBe('standard')
  })

  it('recomposes a blank Session under the named preset', async () => {
    const { remote, selections } = await harness({ presets: ['standard', 'minimal'] })
    await remote.create({ sessionId: brandString<SessionId>('draft') })

    const reused = await remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'minimal' })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'draft', agentPreset: 'minimal' } })
    expect(selections).toEqual([{ sessionId: 'draft', agentPreset: 'minimal' }])
  })

  it('keeps a blank Session that already runs the requested preset', async () => {
    const { ctx, remote, selections } = await harness({ presets: ['standard', 'minimal'] })
    await remote.create({ sessionId: brandString<SessionId>('draft') })
    ctx.sessions.get(brandString<SessionId>('draft'))?.append('agent-preset/selected', { agentPreset: 'minimal' })

    const reused = await remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'minimal' })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'draft', agentPreset: 'minimal' } })
    expect(selections).toEqual([])
  })

  it('validates the requested preset before touching the blank Session', async () => {
    const { remote, selections, presetOf } = await harness({ presets: ['standard', 'minimal'] })
    await remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'minimal' })

    const response = await remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'deleted' })

    expect(response).toMatchObject({ ok: false, error: { code: 'agent-preset/not-found' } })
    expect(selections).toEqual([])
    expect(presetOf(brandString<SessionId>('draft'))).toBe('minimal')
  })

  it('keeps the blank Session unchanged when the requested preset fails to activate', async () => {
    const { remote, selections, presetOf } = await harness({
      presets: ['standard', 'broken'],
      broken: new Set(['broken']),
    })
    await remote.create({ sessionId: brandString<SessionId>('draft') })

    const response = await remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'broken' })

    expect(response).toMatchObject({ ok: false, error: { code: 'agent-preset/invalid' } })
    expect(selections).toEqual([])
    expect(presetOf(brandString<SessionId>('draft'))).toBe('standard')
  })

  it('creates a new Session instead of reusing one that has started', async () => {
    const { ctx, remote, selections, presetOf } = await harness({ presets: ['standard', 'minimal'] })
    await remote.create({ sessionId: brandString<SessionId>('talk'), agentPreset: 'minimal' })
    const talk = ctx.sessions.get(brandString<SessionId>('talk'))
    talk?.append('turn/start', { turn: 1 })
    talk?.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const created = await remote.create({ sessionId: brandString<SessionId>('talk') })

    if (!created.ok) throw new Error(`create failed: ${created.error.message}`)
    expect(created.value.sessionId).not.toBe('talk')
    expect(created.value.agentPreset).toBe('standard')
    expect(selections).toEqual([])
    expect(presetOf(brandString<SessionId>('talk'))).toBe('minimal')
  })

  it('creates a new Session when a turn starts before the preset switch', async () => {
    const { remote } = await harness({
      presets: ['standard', 'minimal'],
      locked: new Set([brandString<SessionId>('racing')]),
    })
    await remote.create({ sessionId: brandString<SessionId>('racing'), agentPreset: 'minimal' })

    const created = await remote.create({ sessionId: brandString<SessionId>('racing') })

    if (!created.ok) throw new Error(`create failed: ${created.error.message}`)
    expect(created.value.sessionId).not.toBe('racing')
  })

  it('serializes concurrent reuse of one Session in request order', async () => {
    const { remote, selections, presetOf } = await harness({ presets: ['standard', 'minimal'] })
    await remote.create({ sessionId: brandString<SessionId>('draft') })

    const [first, second] = await Promise.all([
      remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'minimal' }),
      remote.create({ sessionId: brandString<SessionId>('draft') }),
    ])

    expect(first).toMatchObject({ ok: true, value: { sessionId: 'draft' } })
    expect(second).toMatchObject({ ok: true, value: { sessionId: 'draft', agentPreset: 'standard' } })
    expect(selections).toEqual([
      { sessionId: 'draft', agentPreset: 'minimal' },
      { sessionId: 'draft', agentPreset: 'standard' },
    ])
    expect(presetOf(brandString<SessionId>('draft'))).toBe('standard')
  })

  it('claims one Session in arrival order when an earlier preset resolves later', async () => {
    const minimal = Promise.withResolvers<undefined>()
    const { remote, selections, presetOf } = await harness({
      presets: ['standard', 'minimal'], resolving: new Map([['minimal', minimal.promise]]),
    })
    await remote.create({ sessionId: brandString<SessionId>('draft') })

    const first = remote.create({ sessionId: brandString<SessionId>('draft'), agentPreset: 'minimal' })
    const second = remote.create({ sessionId: brandString<SessionId>('draft') })
    await new Promise(resolve => setTimeout(resolve, 0))
    minimal.resolve(undefined)

    expect(await first).toMatchObject({ ok: true, value: { sessionId: 'draft', agentPreset: 'minimal' } })
    expect(await second).toMatchObject({ ok: true, value: { sessionId: 'draft', agentPreset: 'standard' } })
    expect(selections).toEqual([
      { sessionId: 'draft', agentPreset: 'minimal' },
      { sessionId: 'draft', agentPreset: 'standard' },
    ])
    expect(presetOf(brandString<SessionId>('draft'))).toBe('standard')
  })

  it('shares one creation between concurrent callers of a new identity', async () => {
    const { ctx, remote } = await harness({ presets: ['standard'] })

    const results = await Promise.all([
      remote.create({ sessionId: brandString<SessionId>('fresh') }),
      remote.create({ sessionId: brandString<SessionId>('fresh') }),
    ])

    expect(results).toMatchObject([
      { ok: true, value: { sessionId: 'fresh' } },
      { ok: true, value: { sessionId: 'fresh' } },
    ])
    expect(ctx.agents.list().map(agent => agent.id)).toEqual(['fresh'])
  })

  it('refuses a Session in another directory', async () => {
    const { ctx, remote } = await harness({ presets: ['standard'] })
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-elsewhere-')))
    tempDirs.push(elsewhere)
    await remote.create({ sessionId: brandString<SessionId>('other'), cwd: elsewhere })

    const response = await remote.create({ sessionId: brandString<SessionId>('other') })

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'session/conflict', details: { sessionId: 'other', existingCwd: elsewhere } },
    })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual(['other'])
  })

  it('refuses a Session in another directory before resolving the requested preset', async () => {
    const { remote } = await harness({ presets: ['standard'] })
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-elsewhere-')))
    tempDirs.push(elsewhere)
    await remote.create({ sessionId: brandString<SessionId>('other'), cwd: elsewhere })

    const response = await remote.create({ sessionId: brandString<SessionId>('other'), agentPreset: 'nope' })

    expect(response).toMatchObject({ ok: false, error: { code: 'session/conflict', details: { sessionId: 'other' } } })
  })

  it('leaves a subagent identity to subagent routing', async () => {
    const { ctx, remote, cwd } = await harness({ presets: ['standard'] })
    await createLiveSession(ctx, {
      id: brandString<SessionId>('child'),
      meta: { cwd, parentSession: brandString<SessionId>('parent'), origin: 'subagent' },
    })

    const response = await remote.create({ sessionId: brandString<SessionId>('child') })

    expect(response).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
  })

  it('reuses a preset-less blank Session unchanged when no roster is composed', async () => {
    const { ctx, remote } = await harness()
    await remote.create({ sessionId: brandString<SessionId>('s5') })

    const reused = await remote.create({ sessionId: brandString<SessionId>('s5') })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 's5' } })
    expect(ctx.sessions.get(brandString<SessionId>('s5'))?.header.agentPreset).toBeUndefined()
  })

  it('explains why a preset-less Session cannot be adopted under one', async () => {
    const { remote } = await harness()
    await remote.create({ sessionId: brandString<SessionId>('s7') })

    const response = await remote.create({ sessionId: brandString<SessionId>('s7'), agentPreset: 'standard' })

    expect(response).toMatchObject({
      ok: false,
      error: {
        code: 'agent-preset/conflict',
        details: {
          sessionId: 's7',
          requestedPreset: 'standard',
        },
      },
    })
    if (response.ok) throw new Error('unreachable')
    expect('existingPreset' in response.error.details).toBe(false)
    expect(response.error.message).toBe('the deployment composes no agent preset roster, so session "s7" cannot run preset "standard"')
  })
})

describe('session.create reuse of a stored blank Session', () => {
  it('resumes a blank Session whose header records the canonical spelling of a symlinked request', async () => {
    const draft = brandString<SessionId>('linked-draft')
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(base)
    const real = join(base, 'real')
    const link = join(base, 'link')
    mkdirSync(real)
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
    const { ctx, remote, resumed } = await harness({
      presets: ['standard'],
      stored: new Map([[draft, { header: storedHeader(draft, realpathSync.native(real)), events: [modelSelection(0)] }]]),
    })
    await ctx.plugin(LocalFileSystem, { cwd: base })

    expect(await remote.create({ sessionId: draft, cwd: link })).toMatchObject({ ok: true, value: { sessionId: 'linked-draft' } })
    expect(resumed).toEqual(['linked-draft'])
  })

  it('resumes a blank Session whose recorded preset is no longer declared under the default', async () => {
    const draft = brandString<SessionId>('stale-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { remote, resumed, presetOf, selectedEvents } = await harness({
      presets: ['standard', 'minimal'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'liangshen' }), events: [modelSelection(0)] }]]),
    })

    const reused = await remote.create({ sessionId: draft, cwd })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'stale-draft', agentPreset: 'standard' } })
    expect(resumed).toEqual(['stale-draft'])
    expect(presetOf(draft)).toBe('standard')
    expect(selectedEvents(draft)).toEqual([{ agentPreset: 'standard' }])
  })

  it('resumes a blank Session under the default even when its previous choice is still declared', async () => {
    const draft = brandString<SessionId>('picked-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { remote, presetOf, selectedEvents } = await harness({
      presets: ['standard', 'minimal'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'standard' }), events: [presetSelection(0, 'minimal')] }]]),
    })

    const reused = await remote.create({ sessionId: draft, cwd })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'picked-draft', agentPreset: 'standard' } })
    expect(presetOf(draft)).toBe('standard')
    expect(selectedEvents(draft)).toEqual([{ agentPreset: 'minimal' }, { agentPreset: 'standard' }])
  })

  it('resumes a blank Session under its recorded preset when the caller names it', async () => {
    const draft = brandString<SessionId>('restored-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { remote, presetOf, selectedEvents } = await harness({
      presets: ['standard', 'minimal'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'standard' }), events: [presetSelection(0, 'minimal')] }]]),
    })

    const reused = await remote.create({ sessionId: draft, cwd, agentPreset: 'minimal' })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'restored-draft', agentPreset: 'minimal' } })
    expect(presetOf(draft)).toBe('minimal')
    expect(selectedEvents(draft)).toEqual([{ agentPreset: 'minimal' }])
  })

  it('rejects a named preset that is no longer declared without resuming the Session', async () => {
    const draft = brandString<SessionId>('stale-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { ctx, remote, resumed } = await harness({
      presets: ['standard'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'liangshen' }), events: [modelSelection(0)] }]]),
    })

    const response = await remote.create({ sessionId: draft, cwd, agentPreset: 'liangshen' })

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'agent-preset/not-found', details: { agentPreset: 'liangshen', available: ['standard'] } },
    })
    expect(resumed).toEqual([])
    expect(ctx.agents.list()).toEqual([])
  })

  it('creates a new Session instead of resuming one that has started', async () => {
    const talk = brandString<SessionId>('stored-talk')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { remote, resumed } = await harness({
      presets: ['standard'],
      stored: new Map([[talk, { header: storedHeader(talk, cwd, { agentPreset: 'liangshen' }), events: completedTurn(0) }]]),
    })

    const created = await remote.create({ sessionId: talk, cwd })

    if (!created.ok) throw new Error(`create failed: ${created.error.message}`)
    expect(created.value.sessionId).not.toBe('stored-talk')
    expect(created.value.agentPreset).toBe('standard')
    expect(resumed).toEqual([])
  })

  it('creates a new Session when another owner holds the blank Session', async () => {
    const draft = brandString<SessionId>('held-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { ctx, remote } = await harness({
      presets: ['standard'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'standard' }), events: [modelSelection(0)] }]]),
      held: new Set([draft]),
    })

    const created = await remote.create({ sessionId: draft, cwd })

    if (!created.ok) throw new Error(`create failed: ${created.error.message}`)
    expect(created.value.sessionId).not.toBe('held-draft')
    expect(ctx.sessions.get(draft)).toBeUndefined()
  })

  it('reuses the Agent another resume published while holding the writer', async () => {
    const draft = brandString<SessionId>('contended-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { remote, selections, presetOf } = await harness({
      presets: ['standard', 'minimal'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'minimal' }), events: [modelSelection(0)] }]]),
      publishedByOtherResume: new Set([draft]),
    })

    const reused = await remote.create({ sessionId: draft, cwd })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'contended-draft', agentPreset: 'standard' } })
    expect(selections).toEqual([{ sessionId: 'contended-draft', agentPreset: 'standard' }])
    expect(presetOf(draft)).toBe('standard')
  })

  it('reports an unreadable Session instead of creating another one', async () => {
    const { ctx, remote } = await harness({ presets: ['standard'] })
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockRejectedValue(new Error('storage offline'))

    const response = await remote.create({ sessionId: brandString<SessionId>('unreadable') })

    expect(response).toMatchObject({ ok: false, error: { code: 'gateway/internal' } })
    expect(ctx.agents.list()).toEqual([])
  })

  it('reports a storage failure instead of creating another Session', async () => {
    const draft = brandString<SessionId>('unreadable-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { ctx, remote } = await harness({
      presets: ['standard'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'standard' }), events: [modelSelection(0)] }]]),
      unreadable: new Set([draft]),
    })

    const response = await remote.create({ sessionId: draft, cwd })

    expect(response).toMatchObject({ ok: false, error: { code: 'gateway/internal' } })
    expect(ctx.agents.list()).toEqual([])
  })

  it('creates a new Session when the blank Session started after it was observed', async () => {
    const draft = brandString<SessionId>('overtaken-draft')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { ctx, remote, resumed } = await harness({
      presets: ['standard', 'minimal'],
      stored: new Map([[draft, { header: storedHeader(draft, cwd, { agentPreset: 'minimal' }), events: [modelSelection(0)] }]]),
      writtenSinceObservation: new Map([[draft, completedTurn(1)]]),
    })

    const created = await remote.create({ sessionId: draft, cwd })

    if (!created.ok) throw new Error(`create failed: ${created.error.message}`)
    expect(created.value.sessionId).not.toBe('overtaken-draft')
    expect(resumed).toEqual(['overtaken-draft'])
    expect(ctx.sessions.get(draft)).toBeUndefined()
  })

  it('refuses a stored Session in another directory', async () => {
    const other = brandString<SessionId>('stored-other')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { remote, resumed } = await harness({
      presets: ['standard'],
      stored: new Map([[other, { header: storedHeader(other, '/elsewhere'), events: [modelSelection(0)] }]]),
    })

    const response = await remote.create({ sessionId: other, cwd })

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'session/conflict', details: { sessionId: 'stored-other', existingCwd: '/elsewhere' } },
    })
    expect(resumed).toEqual([])
  })

  it('leaves a stored subagent identity to subagent routing', async () => {
    const child = brandString<SessionId>('stored-child')
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-preset-stored-')))
    tempDirs.push(cwd)
    const { remote, resumed } = await harness({
      presets: ['standard'],
      stored: new Map([[child, {
        header: storedHeader(child, cwd, { parentSession: brandString<SessionId>('parent'), origin: 'subagent' }),
        events: [modelSelection(0)],
      }]]),
    })

    const response = await remote.create({ sessionId: child, cwd })

    expect(response).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    expect(resumed).toEqual([])
  })
})

describe('session.create Workspace placement', () => {
  it('reuses a blank member of the requested Workspace', async () => {
    const draft = brandString<SessionId>('member-draft')
    const { remote } = await harness({ presets: ['standard'], workspace: { members: [draft], archived: [] } })
    await remote.create({ sessionId: draft })

    const reused = await remote.create({ sessionId: draft, workspaceId: WORKSPACE })

    expect(reused).toMatchObject({ ok: true, value: { sessionId: 'member-draft' } })
  })

  it.each([
    { name: 'outside the Workspace', members: [], archived: [] },
    { name: 'archived', members: [brandString<SessionId>('placed-draft')], archived: [brandString<SessionId>('placed-draft')] },
  ])('creates a new Session instead of reusing a blank Session $name', async ({ members, archived }) => {
    const draft = brandString<SessionId>('placed-draft')
    const { remote, selections, presetOf } = await harness({ presets: ['standard', 'minimal'], workspace: { members, archived } })
    await remote.create({ sessionId: draft, agentPreset: 'minimal' })

    const created = await remote.create({ sessionId: draft, workspaceId: WORKSPACE })

    if (!created.ok) throw new Error(`create failed: ${created.error.message}`)
    expect(created.value.sessionId).not.toBe('placed-draft')
    expect(selections).toEqual([])
    expect(presetOf(draft)).toBe('minimal')
  })
})
