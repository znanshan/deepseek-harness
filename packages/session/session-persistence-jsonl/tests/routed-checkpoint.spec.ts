import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { appendFile, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { generationLogPath } from '../src/format.ts'

describe.each(['none', 'zstd'] as const)('routed checkpoint (%s)', (compression) => {
  async function harness() {
    const root = await mkdtemp(join(tmpdir(), 'dsh-routed-checkpoint-'))
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(Jsonl, { root, compression })
    return { ctx, root, dispose: async () => {
      try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
    } }
  }

  it('refuses an existing stored identity with no active writer', async () => {
    const { ctx, root, dispose } = await harness()
    try {
      const session = await createLiveSession(ctx, { id: SessionId('missing-route') })
      const writer = await ctx.sessionPersistence.create(session.header)
      session.append('turn/start', { turn: 1 })
      expect(await ctx.sessions.flush(session)).toBe(true)
      await writer.close()
      const path = generationLogPath(root, session.header.cwd, session.id, session.header.version, compression)
      const before = await readFile(path)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await expect(ctx.sessions.flush(session)).rejects.toThrow(/no active routed writer/)
      expect(await readFile(path)).toEqual(before)
    } finally { await dispose() }
  })

  it('confirms only an exact checkpointed event on the matching live route', async () => {
    const { ctx, root, dispose } = await harness()
    try {
      const session = await createLiveSession(ctx, { id: SessionId('exact-routed-event') })
      const writer = await ctx.sessionPersistence.create(session.header)
      session.append('turn/start', { turn: 1 })
      const event = (await session.readEvents())[0]!
      const prove = () => ctx.sessionPersistence.confirmRoutedEvent(session, event)
      const path = generationLogPath(root, session.header.cwd, session.id, session.header.version, compression)
      await expect(prove()).rejects.toThrow(/not an admitted routed checkpoint/)
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await ctx.sessions.flush(session)
      const bytes = await readFile(path)
      await expect(prove()).resolves.toBe(true)
      await expect(ctx.sessionPersistence.confirmRoutedEvent(session, { ...event, time: event.time + 1 }))
        .rejects.toThrow(/not an admitted routed checkpoint/)
      await expect(ctx.sessionPersistence.confirmRoutedEvent(session, event, AbortSignal.abort()))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(await readFile(path)).toEqual(bytes)
      await writer.close()
      await expect(prove()).rejects.toThrow(/no matching routed writer/)
      expect(await readFile(path)).toEqual(bytes)
    } finally { await dispose() }
  })

  it('never transfers the old writer to another live object with the same id and header', async () => {
    const { ctx, root, dispose } = await harness()
    try {
      const originalData = await ctx.sessionData.create(SessionId('replacement-route'))
      const original = ctx.sessions.prepare(originalData, { mode: 'create' })
      const detach = ctx.sessions.enter(original)
      ctx.sessions.announce(original)
      const writer = await ctx.sessionPersistence.create(original.header)
      original.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(original)
      const path = generationLogPath(root, original.header.cwd, original.id, original.header.version, compression)
      const before = await readFile(path)
      // Hold the old writer across disposal so a new lifecycle overlaps it.
      const close = vi.spyOn(writer, 'close').mockResolvedValue(undefined)
      detach()
      const replacementData = await ctx.sessionData.create(original.id, original.header, { seed: original.snapshotEvents() })
      const replacement = ctx.sessions.prepare(replacementData, { mode: 'create' })
      const remove = ctx.sessions.enter(replacement)
      try {
        ctx.sessions.announce(replacement)
        replacement.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await expect(ctx.sessions.flush(replacement)).rejects.toThrow(/different live Session/)
        await ctx.sessionPersistence.flush()
        expect(await readFile(path)).toEqual(before)
      } finally {
        remove()
        expect(close).toHaveBeenCalledTimes(1)
        close.mockRestore()
        await writer.close()
      }
    } finally { await dispose() }
  })

  it('does not acknowledge an equal-length foreign persisted prefix as this live Session', async () => {
    const { ctx, root, dispose } = await harness()
    try {
      const session = await createLiveSession(ctx, { id: SessionId('foreign-prefix') })
      session.append('turn/start', { turn: 1 })
      const writer = await ctx.sessionPersistence.create(session.header)
      try {
        await writer.append([{ ...session.snapshotEvents()[0]!, time: session.snapshotEvents()[0]!.time + 1 }])
        const path = generationLogPath(root, session.header.cwd, session.id, session.header.version, compression)
        const before = await readFile(path)
        await expect(ctx.sessions.flush(session)).rejects.toThrow(/prefix differs/)
        expect(await readFile(path)).toEqual(before)
      } finally { await writer.close() }
    } finally { await dispose() }
  })

  it('explicit flush makes a recovered tail durable without requiring a new semantic event', async () => {
    const { ctx, root, dispose } = await harness()
    try {
      const session = await createLiveSession(ctx, { id: SessionId('recovered-flush') })
      const initial = await ctx.sessionPersistence.create(session.header)
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await ctx.sessions.flush(session)
      await initial.close()
      const path = generationLogPath(root, session.header.cwd, session.id, session.header.version, compression)
      const committed = await readFile(path)
      // Incomplete final record/frame: the durable complete prefix remains valid.
      const torn = compression === 'none' ? Buffer.from('{"type":"turn/start"') : Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      await appendFile(path, torn)
      const revision = (await ctx.sessionPersistence.stat(session.id))!.revision
      const refused = await ctx.sessionPersistence.open(session.id, 'write', { expectedCurrentRevision: revision })
      // The shared barrier must not perform physical repair on an outstanding
      // detached admission claim. Only its owner can activate the mutation.
      await expect(ctx.sessionPersistence.flush()).rejects.toThrow(/flush failed/)
      await expect(ctx.sessions.flush(session)).rejects.toThrow(/not admitted/)
      await refused.close()
      expect(await readFile(path)).toEqual(Buffer.concat([committed, torn]))
      const writer = await ctx.sessionPersistence.open(session.id, 'write')
      try {
        await writer.flush()
        expect(await readFile(path)).toEqual(committed)
        await writer.flush()
        expect(await readFile(path)).toEqual(committed)
      } finally { await writer.close() }
    } finally { await dispose() }
  })

  it('refuses a writer that missed the required live prefix before materialization', async () => {
    const { ctx, root, dispose } = await harness()
    try {
      const session = await createLiveSession(ctx, { id: SessionId('missing-prefix') })
      session.append('turn/start', { turn: 1 })
      const writer = await ctx.sessionPersistence.create(session.header)
      try {
        const path = generationLogPath(root, session.header.cwd, session.id, session.header.version, compression)
        await expect(ctx.sessions.flush(session)).rejects.toThrow(/missing required prefix/)
        await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
        await writer.append(session.snapshotEvents())
        expect(await ctx.sessions.flush(session)).toBe(true)
        await using reader = await ctx.sessionPersistence.open(session.id, 'read')
        expect((await reader.read()).events).toEqual(session.snapshotEvents())
      } finally { await writer.close() }
    } finally { await dispose() }
  })

  it.each([
    ['missing', 'flush'], ['replaced', 'flush'], ['missing', 'append'], ['replaced', 'append'], ['modified', 'append'],
  ] as const)('refuses a cold writer after its physical generation is %s (%s first)', async (scenario, first) => {
    const { ctx, root, dispose } = await harness()
    try {
      const session = await createLiveSession(ctx, { id: SessionId('physical-generation') })
      const initial = await ctx.sessionPersistence.create(session.header)
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      await initial.close()
      const path = generationLogPath(root, session.header.cwd, session.id, session.header.version, compression)
      const before = await readFile(path)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const suffix = session.snapshotEvents().slice(1)
      const writer = await ctx.sessionPersistence.open(session.id, 'write')
      try {
        if (scenario === 'modified') await writeFile(path, Buffer.from('foreign suffix'), { flag: 'a' })
        else {
          await rename(path, path + '.displaced')
          if (scenario === 'replaced') await writeFile(path, before)
        }
        if (first === 'flush') await expect(writer.flush()).rejects.toThrow(/ownership was lost/)
        await expect(writer.append(suffix)).rejects.toThrow(/ownership was lost/)
        await expect(writer.flush()).rejects.toThrow(/ownership was lost/)
        if (scenario === 'missing') await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
        else if (scenario === 'modified') expect(await readFile(path)).toEqual(Buffer.concat([before, Buffer.from('foreign suffix')]))
        else expect(await readFile(path)).toEqual(before)
        if (scenario !== 'modified') expect(await readFile(path + '.displaced')).toEqual(before)
      } finally {
        await writer.close()
      }
    } finally { await dispose() }
  })
})
