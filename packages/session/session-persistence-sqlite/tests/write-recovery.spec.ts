/** First-write lease failures and cancellation through published Session events. @module */
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as plugin from '../src/index.ts'
import { SessionWriteLease } from '../src/lease.ts'
import { sessionDir } from '../../session-persistence-jsonl/src/format.ts'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-write-recovery-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(plugin, { root, compression: 'none' })
  return { ctx, root }
}

it('refuses an existing stored identity with no active writer', async () => {
  const { ctx } = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('missing-route') })
  const writer = await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  expect(await ctx.sessions.flush(session)).toBe(true)
  await writer.close()
  const before = await ctx.sessionPersistence.stat(session.id)
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await expect(ctx.sessions.flush(session)).rejects.toThrow(/no active routed writer/)
  expect(await ctx.sessionPersistence.stat(session.id)).toEqual(before)
  await using reader = await ctx.sessionPersistence.open(session.id, 'read')
  expect((await reader.read()).events).toHaveLength(1)
})

it('does not acknowledge an equal-length foreign persisted prefix as this live Session', async () => {
  const { ctx } = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('foreign-prefix') })
  session.append('turn/start', { turn: 1 })
  await using writer = await ctx.sessionPersistence.create(session.header)
  const event = session.snapshotEvents()[0]!
  await writer.append([{ ...event, time: event.time + 1 }])
  const before = await ctx.sessionPersistence.stat(session.id)
  await expect(ctx.sessions.flush(session)).rejects.toThrow(/prefix differs/)
  expect(await ctx.sessionPersistence.stat(session.id)).toEqual(before)
})

it('does not route a guarded recovery claim before its explicit owner barrier', async () => {
  const { ctx } = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('guarded-claim') })
  const initial = await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  await ctx.sessions.flush(session)
  await initial.close()
  const before = (await ctx.sessionPersistence.stat(session.id))!
  const writer = await ctx.sessionPersistence.open(session.id, 'write', { expectedCurrentRevision: before.revision })
  try {
    await expect(ctx.sessionPersistence.flush()).rejects.toThrow(/flush failed/)
    await expect(ctx.sessions.flush(session)).rejects.toThrow(/not admitted/)
    expect(await ctx.sessionPersistence.stat(session.id)).toEqual(before)
    await writer.flush()
    expect(await ctx.sessions.flush(session)).toBe(true)
  } finally { await writer.close() }
})

it('refuses a writer that missed the required live prefix before materialization', async () => {
  const { ctx } = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('missing-prefix') })
  session.append('turn/start', { turn: 1 })
  await using writer = await ctx.sessionPersistence.create(session.header)
  const before = await ctx.sessionPersistence.stat(session.id)
  await expect(ctx.sessions.flush(session)).rejects.toThrow(/missing required prefix/)
  expect(await ctx.sessionPersistence.stat(session.id)).toEqual(before)
  await writer.append(session.snapshotEvents())
  expect(await ctx.sessions.flush(session)).toBe(true)
  await using reader = await ctx.sessionPersistence.open(session.id, 'read')
  expect((await reader.read()).events).toEqual(session.snapshotEvents())
})

it('retains the memory-only checkpoint no-op for an absent stored identity', async () => {
  const { ctx } = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('memory-only') })
  session.append('turn/start', { turn: 1 })
  expect(await ctx.sessions.flush(session)).toBe(true)
  expect(await ctx.sessionPersistence.stat(session.id)).toBeUndefined()
})

it('persists live events arriving while close drains an earlier batch', async () => {
  const { ctx } = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('close-live-events') })
  const writer = await ctx.sessionPersistence.create(session.header)
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const acquire = SessionWriteLease.acquire.bind(SessionWriteLease)
  const spy = vi.spyOn(SessionWriteLease, 'acquire').mockImplementationOnce(async (dir, id) => {
    entered.resolve(undefined)
    await release.promise
    return acquire(dir, id)
  })
  onTestFinished(() => { release.resolve(undefined); spy.mockRestore() })
  session.append('turn/start', { turn: 1 })
  const closing = writer.close()
  try {
    await entered.promise
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  } finally { release.resolve(undefined) }
  await closing
  await using reader = await ctx.sessionPersistence.open(session.id, 'read')
  expect((await reader.read()).events.map(event => event.seq)).toEqual([0, 1])
})

it('retains a published event when its first lease fails', async () => {
  const { ctx } = await fixture()
  const reported = Promise.withResolvers<undefined>()
  const error = vi.spyOn(ctx.logger, 'error').mockImplementation(() => { reported.resolve(undefined) })
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => { reported.resolve(undefined) })
  const acquire = vi.spyOn(SessionWriteLease, 'acquire')
    .mockRejectedValueOnce(Object.assign(new Error('lease temporarily unavailable'), { code: 'EACCES' }))
  onTestFinished(() => { acquire.mockRestore(); error.mockRestore(); warn.mockRestore() })
  const session = await createLiveSession(ctx, { id: SessionId('lease-retry') })
  const writer = await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  await reported.promise
  expect(acquire).toHaveBeenCalledOnce()
  await expect(ctx.sessions.flush(session)).resolves.toBe(true)
  await writer.close()
  const reader = await ctx.sessionPersistence.open(session.id, 'read')
  try { expect((await reader.read()).events.map(event => event.seq)).toEqual([0]) }
  finally { await reader.close() }
})

it('does not acquire a first lease for a pre-cancelled flush', async () => {
  const { ctx, root } = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('cancelled-flush') })
  const writer = await ctx.sessionPersistence.create(session.header)
  const controller = new AbortController(), reason = new Error('cancel before checkpoint')
  controller.abort(reason)
  const acquire = vi.spyOn(SessionWriteLease, 'acquire')
  try {
    await expect(writer.flush({ signal: controller.signal })).rejects.toBe(reason)
    expect(acquire).not.toHaveBeenCalled()
    await expect(stat(sessionDir(root, undefined, session.id))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { acquire.mockRestore(); await writer.close() }
})
