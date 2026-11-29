/** Browser-origin pending intent only; never a Host acceptance receipt or Session log. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPromptRequest, SessionRequestId } from '../../types.ts'
import { promptProofInput } from '../../prompt-proof.ts'

const DATABASE = 'dsh.session-prompt-intents'
const STORE = 'pending'

export interface PromptIntent {
  readonly version: 1
  readonly requestId: SessionRequestId
  readonly requestProof: string
  readonly draftGeneration?: string
  readonly clientTimeZone?: string
}

export async function createPromptIntent(request: SessionPromptRequest, draftGeneration?: string): Promise<PromptIntent> {
  if (draftGeneration !== undefined && draftGeneration.length === 0) throw new Error('invalid draft generation')
  const bytes = new TextEncoder().encode(promptProofInput(request))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return {
    version: 1, requestId: request.requestId,
    requestProof: 'v1:' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
    ...(draftGeneration === undefined ? {} : { draftGeneration }),
    ...(request.clientTimeZone === undefined ? {} : { clientTimeZone: request.clientTimeZone }),
  }
}

function isIntent(value: unknown): value is PromptIntent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Partial<PromptIntent>
  return record.version === 1 && typeof record.requestId === 'string' && record.requestId.length > 0
    && typeof record.requestProof === 'string' && /^v1:[a-f0-9]{64}$/.test(record.requestProof)
    && Object.keys(record).every(key => ['version', 'requestId', 'requestProof', 'draftGeneration', 'clientTimeZone'].includes(key))
    && (record.draftGeneration === undefined || (typeof record.draftGeneration === 'string' && record.draftGeneration.length > 0))
    && (record.clientTimeZone === undefined || (typeof record.clientTimeZone === 'string' && record.clientTimeZone.length > 0))
}

function sameIntent(a: PromptIntent, b: PromptIntent): boolean {
  return a.requestId === b.requestId && a.requestProof === b.requestProof && a.clientTimeZone === b.clientTimeZone
    && a.draftGeneration === b.draftGeneration
}

function openIntents(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DATABASE, 1)
    let blocked = false
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE) }
    request.onerror = () => { reject(request.error ?? new Error('pending prompt storage open failed')) }
    request.onblocked = () => { blocked = true; reject(new Error('pending prompt storage is blocked')) }
    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
  })
}

/** Strict transaction completes before dispatch, even across competing tabs. */
async function updateIntent(
  sessionId: SessionId, intent: PromptIntent, operation: 'claim' | 'release',
): Promise<SessionRequestId | undefined> {
  const db = await openIntents()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' })
      if (tx.durability !== 'strict') {
        tx.abort()
        reject(new Error('strict pending prompt storage is unavailable'))
        return
      }
      const store = tx.objectStore(STORE)
      let previous: SessionRequestId | undefined
      tx.oncomplete = () => { resolve(previous) }
      tx.onabort = () => { reject(tx.error ?? new Error('pending prompt transaction aborted')) }
      const read = store.get(sessionId)
      read.onsuccess = () => {
        const value: unknown = read.result
        const legacy = typeof value === 'string' && value.length > 0
        if (value !== undefined && !legacy && !isIntent(value)) { tx.abort(); return }
        previous = legacy ? value as SessionRequestId : isIntent(value) ? value.requestId : undefined
        if (operation === 'claim' && previous === undefined) store.add(intent, sessionId)
        if (operation === 'release') {
          if (!isIntent(value) || !sameIntent(value, intent)) { tx.abort(); return }
          store.delete(sessionId)
        }
      }
    })
  } finally { db.close() }
}

export function claimPromptIntent(sessionId: SessionId, intent: PromptIntent): Promise<SessionRequestId | undefined> {
  return updateIntent(sessionId, intent, 'claim')
}

export async function releasePromptIntent(sessionId: SessionId, intent: PromptIntent): Promise<void> {
  const previous = await updateIntent(sessionId, intent, 'release')
  if (previous !== intent.requestId) throw new Error('pending prompt identity changed before settlement')
}

/** Read a complete original binding. Unknown or legacy storage never supplies a replay key. */
export async function readPromptIntent(sessionId: SessionId): Promise<PromptIntent | undefined> {
  const db = await openIntents()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' })
      if (tx.durability !== 'strict') {
        tx.abort()
        reject(new Error('strict pending prompt storage is unavailable'))
        return
      }
      let intent: PromptIntent | undefined
      tx.oncomplete = () => resolve(intent)
      tx.onabort = () => reject(tx.error ?? new Error('pending prompt binding is unavailable'))
      const read = tx.objectStore(STORE).get(sessionId)
      read.onsuccess = () => {
        if (read.result === undefined) return
        if (!isIntent(read.result)) { tx.abort(); return }
        intent = read.result
      }
    })
  } finally { db.close() }
}

/** Serialize cooperating same-origin sends and reconciliation through local settlement. */
export function withPromptIntentLock<T>(sessionId: SessionId, run: () => Promise<T>): Promise<T | undefined> {
  const locks = window.navigator.locks
  if (locks === undefined) throw new Error('pending prompt locking is unavailable')
  return locks.request(DATABASE + ':' + sessionId, { ifAvailable: true }, lock =>
    lock === null ? undefined : run())
}
