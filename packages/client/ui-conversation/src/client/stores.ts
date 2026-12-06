/** Per-session Conversation store shared by the shell body and header. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConversationFocus, ConversationStoreState, ConversationViewRequest } from './contract/views.ts'
import type { DraftInput, DraftSnapshot } from './contract/draft-editor.ts'
import { parseStoredDraft, resolveDraftInput } from './draft.ts'
import type { SubmitOutcome } from './contract/input.ts'

const CONVERSATION_STORE_KEY = 'dsh.conversation'
const CONVERSATION_VIEW_KEY = 'dsh.conversation-view'

/** Declared write set for the Conversation shell. */
type ConversationActions = {
  setDraft: (draft: ConversationStoreState, text: DraftInput) => void
  setView: (draft: ConversationStoreState, view: string) => void
  openView: (draft: ConversationStoreState, view: string, focus: ConversationFocus) => void
  completeViewRequest: (draft: ConversationStoreState) => void
}

function decodeRecord(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined
  const value: unknown = JSON.parse(raw)
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function browserLocks(): LockManager | undefined {
  return typeof navigator === 'undefined' ? undefined : (navigator as Partial<Navigator>).locks
}

function browserDraftOwnerEnabled(): boolean {
  if (typeof window === 'undefined') return false
  try { return window.indexedDB !== undefined || browserLocks() !== undefined }
  catch { return true }
}

const EMPTY_DRAFT: DraftSnapshot = { text: '', references: [] }

function generationOf(record: Record<string, unknown> | undefined): string | undefined {
  return typeof record?.generation === 'string' && record.generation.length > 0
    && parseStoredDraft(record.draft) !== undefined ? record.generation : undefined
}

/** Session-scoped cooperating draft writer. Web Locks serialize physical
 * record changes, not Host execution or disk durability. */
export class DraftOwner {
  readonly initial: DraftSnapshot
  private expected: string | null | undefined
  private desired: string
  private pending: Promise<boolean> = Promise.resolve(true)

  constructor(private readonly key: string) {
    let draft: DraftSnapshot | undefined
    try {
      this.expected = localStorage.getItem(key)
      if (this.expected !== null) {
        draft = parseStoredDraft(decodeRecord(this.expected)?.draft)
        if (draft === undefined) this.expected = undefined
      }
    } catch { this.expected = undefined }
    this.initial = resolveDraftInput(draft ?? '')
    this.desired = JSON.stringify(this.initial)
  }

  private async mutate<T>(fn: () => T): Promise<T> {
    const locks = browserLocks()
    if (locks === undefined) throw new Error('Draft locking is unavailable')
    return locks.request(this.key, fn)
  }

  private replace(draft: DraftSnapshot): string {
    const generation = randomUUID()
    const raw = JSON.stringify({ ...viewState(readRecord(this.key)), draft, generation })
    localStorage.setItem(this.key, raw)
    if (localStorage.getItem(this.key) !== raw) throw new Error('Draft write could not be confirmed')
    this.expected = raw
    return generation
  }

  write(input: DraftInput): Promise<boolean> {
    const draft = resolveDraftInput(input)
    const encoded = JSON.stringify(draft)
    if (encoded === this.desired) return this.pending
    this.desired = encoded
    this.pending = this.pending.then(async (saved) => {
      if (!saved) return false
      await this.mutate(() => {
        if (this.expected === undefined || localStorage.getItem(this.key) !== this.expected) {
          throw new Error('Draft generation changed')
        }
        this.replace(draft)
      })
      return true
    }).catch(() => false)
    return this.pending
  }

  /**
   * Settle a confirmed original's saved generation, without deriving identity
   * from current editor text. Never erase a successor, unknown storage, or
   * a draft whose local owner changed before the write cut.
   */
  async settleOriginal(
    generation: string | undefined, current: () => boolean,
  ): Promise<'cleared' | 'preserved' | 'unconfirmed'> {
    if (generation === undefined) return 'preserved'
    const locks = browserLocks()
    if (locks === undefined) return 'unconfirmed'
    try {
      return await locks.request(this.key + ':submit', { ifAvailable: true }, async (lock) => {
        if (lock === null || !await this.pending || !current()) return 'unconfirmed'
        return this.mutate(() => {
          const raw = localStorage.getItem(this.key)
          const actual = generationOf(decodeRecord(raw))
          if (!current() || actual === undefined) return 'unconfirmed'
          if (actual !== generation) return 'preserved'
          if (this.expected !== raw) return 'unconfirmed'
          this.replace(EMPTY_DRAFT)
          this.desired = JSON.stringify(EMPTY_DRAFT)
          return 'cleared'
        })
      })
    } catch { return 'unconfirmed' }
  }

  /** Reserve one exact saved generation before dispatch. A newer valid
   * generation is a successor to preserve, even when its text is identical. */
  async admit(
    signal: AbortSignal, notice: string, run: (settle: () => Promise<boolean>, generation: string) => Promise<SubmitOutcome>,
  ): Promise<SubmitOutcome> {
    const conflict = (): SubmitOutcome => ({ kind: 'error', text: notice })
    const locks = browserLocks()
    if (locks === undefined) return conflict()
    return locks.request(this.key + ':submit', { ifAvailable: true }, async (lock) => {
      if (lock === null || !await this.pending || this.expected === undefined || signal.aborted) return conflict()
      let generation: string
      let original: string | null | undefined
      try {
        generation = await this.mutate(() => {
          if (this.expected === undefined || localStorage.getItem(this.key) !== this.expected || signal.aborted) {
            throw new Error('Draft generation changed')
          }
          const record = decodeRecord(this.expected)
          const value = generationOf(record) ?? this.replace(parseStoredDraft(record?.draft) ?? EMPTY_DRAFT)
          original = this.expected
          return value
        })
      } catch { return conflict() }
      const originalDesired = this.desired
      if (signal.aborted || original === undefined) return conflict()
      const settle = async (): Promise<boolean> => {
        let confirmed = false
        try {
          if (!await this.pending && this.desired !== originalDesired) return false
          confirmed = await this.mutate(() => {
            const current = localStorage.getItem(this.key)
            if (current !== original) {
              const successor = generationOf(decodeRecord(current))
              return successor !== undefined && successor !== generation
            }
            if (this.desired !== originalDesired) return false
            this.replace(EMPTY_DRAFT)
            return true
          })
          return confirmed
        } catch { return false }
        finally {
          // A settled editor's local clear is only a mirror. Do not publish
          // it over a successor or retry a failed physical clear.
          if (confirmed && this.desired === originalDesired) this.desired = JSON.stringify(EMPTY_DRAFT)
        }
      }
      return run(settle, generation)
    })
  }
}

export function createDraftOwner(sessionId: SessionId | string): DraftOwner | undefined {
  return browserDraftOwnerEnabled() ? new DraftOwner(scopedKey(CONVERSATION_STORE_KEY, sessionId)) : undefined
}

function scopedKey(base: string, scopeKey?: string): string {
  return scopeKey === undefined ? base : `${base}.${scopeKey}`
}

/** Only absence permits legacy fallback; malformed or unreadable records do not. */
function readRecord(key: string): Record<string, unknown> | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    return decodeRecord(localStorage.getItem(key))
  } catch { return {} }
}

function viewState(record: Record<string, unknown> | undefined): Pick<ConversationStoreState, 'view' | 'viewRequest'> {
  return {
    view: typeof record?.view === 'string' ? record.view : null,
    viewRequest: restoredViewRequest(record?.viewRequest),
  }
}

function writeRecord(key: string, value: object): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(value))
  } catch (error) { console.error(`conversation store '${key}' persistence failed:`, error) }
}

/**
 * Declare per-session draft persistence and View selection with independent physical writes.
 * @returns the store handle.
 */
export function createConversationStore(shellOwnsDraft = false): EngineStoreHandle<ConversationStoreState, ConversationActions> {
  const handle = defineStore({
    init: (): ConversationStoreState => ({ draft: '', view: null, viewRequest: null }),
    actions: {
      setDraft: (d, text: DraftInput) => { d.draft = text },
      setView: (d, view: string) => { d.view = view },
      openView: (d, view: string, focus: ConversationFocus) => {
        d.view = view
        d.viewRequest = { view, focus }
      },
      completeViewRequest: (d) => { d.viewRequest = null },
    },
  })
  return {
    spec: { ...handle.spec, persist: CONVERSATION_STORE_KEY },
    create(scopeKey) {
      const draftKey = scopedKey(CONVERSATION_STORE_KEY, scopeKey)
      const viewKey = scopedKey(CONVERSATION_VIEW_KEY, scopeKey)
      const legacy = readRecord(draftKey)
      const parsed = parseStoredDraft(legacy?.draft)
      const instance = handle.create(scopeKey)
      const mirror = shellOwnsDraft && scopeKey !== undefined && browserDraftOwnerEnabled()
      const owner = scopeKey === undefined || mirror ? undefined : createDraftOwner(scopeKey)
      instance.store.set({ draft: parsed === undefined ? '' : typeof legacy?.draft === 'string' ? legacy.draft : parsed,
        ...viewState(readRecord(viewKey) ?? legacy) })
      const persistView = (): void => {
        const { view, viewRequest } = instance.getSnapshot()
        writeRecord(viewKey, { view, viewRequest })
      }
      return {
        ...instance,
        actions: {
          setDraft: (text) => {
            instance.actions.setDraft(text)
            if (mirror) return
            if (owner !== undefined) { void owner.write(text); return }
            writeRecord(draftKey, { ...viewState(readRecord(draftKey)), draft: instance.getSnapshot().draft })
          },
          setView: (view) => { instance.actions.setView(view); persistView() },
          openView: (view, focus) => { instance.actions.openView(view, focus); persistView() },
          completeViewRequest: () => { instance.actions.completeViewRequest(); persistView() },
        },
        clearPersisted: () => {
          for (const key of [draftKey, viewKey]) {
            try { if (typeof localStorage !== 'undefined') localStorage.removeItem(key) } catch { /* best-effort cleanup */ }
          }
        },
      }
    },
  }
}

/**
 * Read the pending focus request restored from storage. The request is returned only when its `focus`
 * is an object with a string `kind`; any other value is dropped because the request is a one-shot jump.
 * Payload fields are not validated, because plugins add kinds; Views read them defensively.
 * @param request - `viewRequest` as rehydrated from the persisted store value.
 * @returns the request when its focus carries a kind tag, otherwise null.
 */
export function restoredViewRequest(request: unknown): ConversationViewRequest | null {
  if (typeof request !== 'object' || request === null) return null
  if (!('view' in request) || typeof request.view !== 'string') return null
  if (!('focus' in request) || typeof request.focus !== 'object' || request.focus === null) return null
  if (!('kind' in request.focus) || typeof request.focus.kind !== 'string') return null
  // The kind tag is the persisted discriminant; Views switch on it and ignore kinds they do not accept.
  return request as ConversationViewRequest
}

/**
 * Read a Session's draft before its input source is published to React.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns saved semantic content, or an empty document when storage is absent or invalid.
 */
export function readConversationDraft(sessionId: SessionId): DraftSnapshot {
  return parseStoredDraft(readRecord(scopedKey(CONVERSATION_STORE_KEY, sessionId))?.draft) ?? { text: '', references: [] }
}

/**
 * Read the persisted View preference before the Slot store is materialized.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns the preferred View id, or null when storage has no usable value.
 */
export function readConversationViewPreference(sessionId: SessionId): string | null {
  return viewState(readRecord(scopedKey(CONVERSATION_VIEW_KEY, sessionId)) ?? readRecord(scopedKey(CONVERSATION_STORE_KEY, sessionId))).view
}
