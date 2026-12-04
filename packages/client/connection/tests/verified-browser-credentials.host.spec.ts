/** Connection must recheck its enrollment lifecycle after an asynchronous credential read. */
import { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it } from 'vitest'
import { VerifiedBrowserCredentials } from '../src/verified-browser-credentials.ts'
import { RecordCredentials } from './browser-credentials.ts'

async function withPendingRead(
  observe: (owner: VerifiedBrowserCredentials, finishRead: () => void) => Promise<void>,
): Promise<void> {
  const ctx = new Context()
  const read = Promise.withResolvers<CredentialRecord | undefined>()
  const provider = new RecordCredentials()
  provider.readRecord = () => read.promise
  ctx.provide('credentials', provider as unknown as CredentialProvider)
  const principal = { kind: 'fixture-browser' } as unknown as Principal
  let owner: VerifiedBrowserCredentials | undefined
  const fiber = ctx.plugin({
    inject: ['credentials'],
    apply(child) { owner = new VerifiedBrowserCredentials(child, principal) },
  })
  try {
    await fiber.await()
    if (owner === undefined) throw new Error('fixture owner did not mount')
    await observe(owner, () => { read.resolve(undefined) })
  } finally {
    read.resolve(undefined)
    await fiber.dispose()
  }
}

describe('verified browser enrollment lifecycle', () => {
  it('does not publish a challenge after revocation during a credential read', async () => {
    await withPendingRead(async (owner, finishRead) => {
      const pending = owner.beginEnrollment('http://localhost:12345')
      await owner.revoke()
      finishRead()
      await expect(pending).resolves.toBeUndefined()
      await expect(owner.beginEnrollment('http://localhost:12345')).resolves.toBeUndefined()
    })
  })

  it('rejects a concurrent ceremony while the first read is pending', async () => {
    await withPendingRead(async (owner, finishRead) => {
      const pending = owner.beginEnrollment('http://localhost:12345')
      await expect(owner.beginEnrollment('http://localhost:12345')).resolves.toBeUndefined()
      finishRead()
      const result = await pending
      expect(typeof result?.challenge).toBe('string')
    })
  })
})
