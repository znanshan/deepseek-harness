/** Cancellation and disposal while SQLite opens an existing Session. @module */
import { expect, it, vi } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionWriteLease } from '../src/lease.ts'
import { SqliteStore } from '../src/sqlite.ts'
import { sessionDir } from '../src/paths.ts'
import { persistenceFixture } from './fixtures/persistence.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

it('refuses a stale exact revision without modifying the current log or retaining the writer', async () => {
  const fixture = await persistenceFixture()
  const { persistence } = await fixture.mount('sqlite')
  const header = meta('guard-current-writer')
  const writer = await persistence.create(header)
  const stale = (await persistence.stat(header.id))!.revision
  await writer.append(oneTurnLog())
  await writer.close()
  const current = (await persistence.stat(header.id))!
  const denied = persistence.open(header.id, 'write', { expectedCurrentRevision: stale })
    .then(async handle => { await handle.close(); return 'unexpected writer' })
  await expect(denied).rejects.toThrow(/current revision/i)
  expect(await persistence.stat(header.id)).toMatchObject({ revision: current.revision })
  await expect(persistence.open(header.id, 'read', { expectedCurrentRevision: current.revision })
    .then(async handle => { await handle.close(); return 'unexpected reader' })).rejects.toThrow(/write access/i)
  await using exact = await persistence.open(header.id, 'write', { expectedCurrentRevision: current.revision })
  expect((await exact.read()).events).toEqual(oneTurnLog())
})

it('refuses guarded import of a retained JSONL generation', async () => {
  const fixture = await persistenceFixture()
  const legacy = await fixture.mount('jsonl')
  const header = meta('guard-legacy-import')
  const writer = await legacy.persistence.create(header)
  await writer.append(oneTurnLog())
  await writer.close()
  const before = (await legacy.persistence.stat(header.id))!
  const { persistence } = await fixture.mount('sqlite')
  const guarded = persistence.open(header.id, 'write', { expectedCurrentRevision: before.revision })
    .then(async handle => { await handle.close(); return 'unexpected import' })
  await expect(guarded).rejects.toThrow(/current revision/i)
  expect(await persistence.stat(header.id)).toMatchObject({ revision: before.revision, location: before.location })
  await using trusted = await persistence.open(header.id, 'write')
  expect((await trusted.read()).events).toEqual(oneTurnLog())
})

it('refuses revision drift across acquisition of the actual SQLite writer lease', async () => {
  const fixture = await persistenceFixture()
  const { persistence } = await fixture.mount('sqlite')
  const other = await fixture.mount('sqlite')
  const header = meta('guard-lease-drift')
  const prefix = oneTurnLog()
  const suffix: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(prefix.length), time: 100, data: { turn: 2 } },
    { type: 'turn/end', seq: SessionSeq(prefix.length + 1), time: 101, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const writer = await persistence.create(header)
  await writer.append(prefix)
  await writer.close()
  const expected = (await persistence.stat(header.id))!.revision
  const acquire = SessionWriteLease.acquire.bind(SessionWriteLease)
  const spy = vi.spyOn(SessionWriteLease, 'acquire').mockImplementationOnce(async (directory, id) => {
    spy.mockRestore()
    const concurrent = await other.persistence.open(header.id, 'write')
    await concurrent.append(suffix)
    await concurrent.close()
    return acquire(directory, id)
  })
  try {
    await expect(persistence.open(header.id, 'write', { expectedCurrentRevision: expected })
      .then(async handle => { await handle.close(); return 'unexpected writer' })).rejects.toThrow(/current revision/i)
  } finally { spy.mockRestore() }
  const actual = (await persistence.stat(header.id))!.revision
  expect(actual).not.toBe(expected)
  await using reopened = await persistence.open(header.id, 'write', { expectedCurrentRevision: actual })
  expect((await reopened.read()).events).toEqual([...prefix, ...suffix])
})

it('releases both write leases when cancellation arrives after acquisition', async () => {
  const fixture = await persistenceFixture()
  const { persistence } = await fixture.mount('sqlite')
  const header = meta('cancel-write-open')
  const writer = await persistence.create(header)
  await writer.append(oneTurnLog())
  await writer.close()
  const controller = new AbortController(), reason = new Error('cancel write open')
  const acquire = SessionWriteLease.acquire.bind(SessionWriteLease)
  const spy = vi.spyOn(SessionWriteLease, 'acquire').mockImplementation(async (dir, id) => {
    const lease = await acquire(dir, id)
    if (dir === sessionDir(fixture.root, header.cwd, header.id)) controller.abort(reason)
    return lease
  })
  try {
    await expect(persistence.open(header.id, 'write', { signal: controller.signal })).rejects.toBe(reason)
  } finally { spy.mockRestore() }
  const next = await fixture.mount('sqlite')
  await using reopened = await next.persistence.open(header.id, 'write')
  expect((await reopened.read()).events).toEqual(oneTurnLog())
})

it('returns no history when cancellation arrives during the write-open restore read', async () => {
  const fixture = await persistenceFixture()
  const { persistence } = await fixture.mount('sqlite')
  const header = meta('cancel-restore-read')
  const writer = await persistence.create(header)
  await writer.append(oneTurnLog())
  await writer.close()
  const controller = new AbortController(), reason = new Error('cancel restore read')
  // oxlint-disable-next-line typescript/unbound-method -- Forwarded with its store receiver.
  const read = SqliteStore.prototype.read
  const spy = vi.spyOn(SqliteStore.prototype, 'read').mockImplementationOnce(async function (this: SqliteStore, ...args) {
    const events = await read.call(this, ...args)
    controller.abort(reason)
    return events
  })
  try {
    await expect(persistence.open(header.id, 'write', { signal: controller.signal })).rejects.toBe(reason)
  } finally { spy.mockRestore() }
  await using reopened = await persistence.open(header.id, 'write')
  expect((await reopened.read()).events).toEqual(oneTurnLog())
})

it('releases acquired leases when the provider closes before admitting the write handle', async () => {
  const fixture = await persistenceFixture()
  const { persistence, context } = await fixture.mount('sqlite')
  const header = meta('dispose-write-open')
  const writer = await persistence.create(header)
  await writer.append(oneTurnLog())
  await writer.close()
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const acquire = SessionWriteLease.acquire.bind(SessionWriteLease)
  const spy = vi.spyOn(SessionWriteLease, 'acquire').mockImplementation(async (dir, id) => {
    const lease = await acquire(dir, id)
    if (dir === sessionDir(fixture.root, header.cwd, header.id)) {
      entered.resolve(undefined)
      await release.promise
    }
    return lease
  })
  const rejected = expect(persistence.open(header.id, 'write')).rejects.toMatchObject({ code: 'SESSION_STORAGE_CLOSED' })
  try {
    await entered.promise
    await context.fiber.dispose()
  } finally { release.resolve(undefined); spy.mockRestore() }
  await rejected
  const next = await fixture.mount('sqlite')
  await using reopened = await next.persistence.open(header.id, 'write')
  expect((await reopened.read()).events).toEqual(oneTurnLog())
})
