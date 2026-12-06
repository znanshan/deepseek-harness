/** Per-session Conversation store shared by the shell body and header. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConversationFocus, ConversationStoreState, ConversationViewRequest } from './contract/views.ts'
import type { DraftInput, DraftSnapshot } from './contract/draft-editor.ts'
import { parseStoredDraft } from './draft.ts'

const CONVERSATION_STORE_KEY = 'dsh.conversation'
const CONVERSATION_VIEW_KEY = 'dsh.conversation-view'

/** Declared write set for the Conversation shell. */
type ConversationActions = {
  setDraft: (draft: ConversationStoreState, text: DraftInput) => void
  setView: (draft: ConversationStoreState, view: string) => void
  openView: (draft: ConversationStoreState, view: string, focus: ConversationFocus) => void
  completeViewRequest: (draft: ConversationStoreState) => void
}

function scopedKey(base: string, scopeKey?: string): string {
  return scopeKey === undefined ? base : `${base}.${scopeKey}`
}

/** Only absence permits legacy fallback; malformed or unreadable records do not. */
function readRecord(key: string): Record<string, unknown> | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const raw = localStorage.getItem(key)
    if (raw === null) return undefined
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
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
export function createConversationStore(): EngineStoreHandle<ConversationStoreState, ConversationActions> {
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
