import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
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
