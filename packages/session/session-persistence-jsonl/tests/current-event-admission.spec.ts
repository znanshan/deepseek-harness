import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { generationLogPath, scanLog } from '../src/format.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const id = brandString<SessionId>('current-admission')
const header = { type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 1000, isSeeded: false, delegationDepth: 0 } satisfies SessionHeader & { type: 'session' }
const start = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
const prefix = [header, start].map(row => JSON.stringify(row)).join('\n') + '\n'
const obsoleteTypes = ['tool/code-dispatch-start', 'tool/code-dispatch'] as const

function obsoleteEvent(type: string, ignorable?: true) {
  return {
    type, seq: 1, time: 2,
    data: { rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'read', arguments: {} },
    ...(ignorable ? { ignorable } : {}),
  }
}

describe('current event admission at EOF', () => {
  let root: string
  let ctx: Context

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-current-admission-'))
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  })

  afterEach(async () => {
    try {
      await ctx?.fiber.dispose()
    } finally {
      if (root !== undefined) await rm(root, { recursive: true, force: true })
    }
  })

  async function store(bytes: Buffer): Promise<string> {
    const path = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, 'none')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
    return path
  }

  it.each([{ surfaceOp: 'append' }, { sourceEventSeqs: [] }])('refuses unknown required metadata %j without truncating a provider append', async (metadata) => {
    const event = { type: 'future/required', seq: 0, time: 1, data: {}, ...metadata }
    const bytes = Buffer.from([header, event].map(row => JSON.stringify(row)).join('\n') + '\n')
    expect(scanLog(bytes)).toMatchObject({ events: [event], committedBytes: bytes.length })
    const path = await store(bytes)
    const sourceStat = await stat(path)
    for (const access of ['read', 'write'] as const) {
      const operation = async () => {
        const handle = await ctx.sessionPersistence.open(id, access)
        try {
          if (access === 'read') await handle.read()
          else await handle.append([{ type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } }])
        } finally {
          await handle.close()
        }
      }
      await expect(operation()).rejects.toThrow('unknown to this harness and not marked ignorable')
      expect(await readFile(path)).toEqual(bytes)
      expect(await stat(path)).toMatchObject({ dev: sourceStat.dev, ino: sourceStat.ino })
    }
  })

  it.each(obsoleteTypes)('retains ignorable %s through scanning and a provider append', async (type) => {
    const event = obsoleteEvent(type, true)
    const bytes = Buffer.from(prefix + JSON.stringify(event) + '\n')
    expect(scanLog(bytes)).toMatchObject({ events: [start, event], committedBytes: bytes.length })
    const path = await store(bytes)
    const writer = await ctx.sessionPersistence.open(id, 'write')
    try {
      expect((await writer.read()).events).toEqual([start, event])
      await writer.append([{
        type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } },
      }])
    } finally {
      await writer.close()
    }
    expect((await readFile(path)).subarray(0, bytes.length)).toEqual(bytes)
  })

  it.each(['none', 'zstd'] as const)('admits the empty first head in a later %s batch and rejects a misplaced head before physical mutation', async (compression) => {
    await ctx.fiber.dispose()
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const firstTurn: SessionEvent = { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }
    const head = (seq: number): SessionEvent => ({
      type: 'system/message', seq: SessionSeq(seq), time: seq + 1, surfaceOp: 'append',
      data: { turn: 1, step: 0, message: createSystemMessage('') },
    })
    const human = (seq: number): SessionEvent => ({
      type: 'user/message', seq: SessionSeq(seq), time: seq + 1, surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: 'original Human' }], source: { kind: 'user' } }),
    })
    const { type: _type, ...meta } = header
    const writer = await ctx.sessionPersistence.create(meta)
    const path = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, compression)
    try {
      await expect(writer.append([head(0)])).rejects.toThrow(/open first turn/)
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await writer.append([firstTurn])
      const original = await readFile(path)
      await expect(writer.append([human(1), head(2)])).rejects.toThrow()
      expect(await readFile(path)).toEqual(original)
      await writer.append([head(1), human(2)])
      const accepted = await readFile(path)
      await expect(writer.append([head(3)])).rejects.toThrow()
      expect(await readFile(path)).toEqual(accepted)
    } finally {
      await writer.close()
    }
    const beforeResume = await readFile(path)
    const resumed = await ctx.sessionPersistence.open(id, 'write')
    try {
      await expect(resumed.append([head(3)])).rejects.toThrow(/precede all model steps and surface messages/)
      expect(await readFile(path)).toEqual(beforeResume)
      const realStep = { turn: 2, step: 1 }
      await resumed.append([
        { type: 'turn/end', seq: SessionSeq(3), time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: SessionSeq(4), time: 5, data: { turn: 2 } },
        { type: 'step/start', seq: SessionSeq(5), time: 6, data: realStep },
        { type: 'system/message', seq: SessionSeq(6), time: 7,
          data: { ...realStep, message: createSystemMessage('real first prompt') },
          surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(1) }, sourceEventSeqs: [SessionSeq(1)] },
        { type: 'step/end', seq: SessionSeq(7), time: 8, data: realStep },
        { type: 'turn/end', seq: SessionSeq(8), time: 9, data: { turn: 2, reason: { kind: 'completed' } } },
      ])
    } finally {
      await resumed.close()
    }
    expect((await readFile(path)).subarray(0, beforeResume.length)).toEqual(beforeResume)
    await ctx.fiber.dispose()
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try {
      expect((await reader.read()).events.map(event => event.type)).toEqual([
        'turn/start', 'system/message', 'user/message', 'turn/end',
        'turn/start', 'step/start', 'system/message', 'step/end', 'turn/end',
      ])
    } finally {
      await reader.close()
    }
  })

})
