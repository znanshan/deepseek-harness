// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DraftSnapshot } from '../src/client/contract/draft-editor.ts'
import {
  createConversationStore, createDraftOwner, readConversationDraft, readConversationViewPreference, restoredViewRequest,
} from '../src/client/stores.ts'

const KEY = 'dsh.conversation'
const VIEW_KEY = 'dsh.conversation-view'

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createConversationStore', () => {
  it('reconciles only an exact saved draft generation and preserves a same-text successor', async () => {
    vi.stubGlobal('navigator', { locks: { request: async (_name: string, ...args: unknown[]) => {
      const fn = args.at(-1) as (lock: object) => unknown
      return fn({})
    } } })
    const id = 'original-reconcile' as SessionId
    const key = `${KEY}.${id}`
    const seed = (generation: string) => localStorage.setItem(key, JSON.stringify({
      draft: { text: 'original', references: [] }, generation,
    }))
    seed('original-generation')
    const owner = createDraftOwner(id)!
    expect(await owner.settleOriginal('original-generation', () => false)).toBe('unconfirmed')
    expect(readConversationDraft(id).text).toBe('original')
    seed('successor-generation')
    const successor = localStorage.getItem(key)
    expect(await owner.settleOriginal('original-generation', () => true)).toBe('preserved')
    expect(localStorage.getItem(key)).toBe(successor)
    seed('original-generation')
    const reopened = createDraftOwner(id)!
    expect(await reopened.settleOriginal('original-generation', () => true)).toBe('cleared')
    expect(readConversationDraft(id).text).toBe('')
    expect(JSON.parse(localStorage.getItem(key)!).generation).not.toBe('original-generation')
    localStorage.setItem(key, '{invalid')
    expect(await reopened.settleOriginal('original-generation', () => true)).toBe('unconfirmed')
    expect(localStorage.getItem(key)).toBe('{invalid')
  })

  it('never restores a stale draft when another live instance changes only its View', () => {
    const sessionId = 'same-session' as SessionId
    const writer = createConversationStore().create(sessionId)
    writer.actions.setDraft('submitted')
    const stale = createConversationStore().create(sessionId)
    writer.actions.setDraft({ text: '', references: [] })
    stale.actions.setView('trajectory')
    expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
    stale.actions.openView('chat', { kind: 'tool-call', callId: 'call' })
    stale.actions.completeViewRequest()
    expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
    expect(readConversationViewPreference(sessionId)).toBe('chat')
  })

  it('a cooperating browser writer cannot replace a successor generation with a stale clear', async () => {
    const id = 'same-text-successor' as SessionId
    const lock = { request: async (_name: string, callback: () => unknown) => callback() }
    vi.stubGlobal('navigator', { locks: lock })
    const first = createConversationStore().create(id)
    first.actions.setDraft('same text')
    await vi.waitFor(() => expect(readConversationDraft(id).text).toBe('same text'))
    const second = createConversationStore().create(id)
    second.actions.setDraft('intermediate')
    await vi.waitFor(() => expect(readConversationDraft(id).text).toBe('intermediate'))
    second.actions.setDraft('same text')
    await vi.waitFor(() => expect(readConversationDraft(id).text).toBe('same text'))
    const successor = localStorage.getItem(`${KEY}.${id}`)
    first.actions.setDraft('')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(localStorage.getItem(`${KEY}.${id}`)).toBe(successor)
    expect(readConversationDraft(id).text).toBe('same text')
    expect(JSON.parse(successor!).generation).toEqual(expect.any(String))
  })

  it('does not reset a more recent View preference when persisting a draft', () => {
    const sessionId = 'view-race' as SessionId
    const writer = createConversationStore().create(sessionId)
    writer.actions.setView('chat')
    const stale = createConversationStore().create(sessionId)
    writer.actions.setView('trajectory')
    stale.actions.setDraft('new content')
    expect(readConversationViewPreference(sessionId)).toBe('trajectory')
    expect(readConversationDraft(sessionId).text).toBe('new content')
  })

  it('restores a structured focus from the independent View record', () => {
    const id = 'focus-record' as SessionId
    const store = createConversationStore().create(id)
    const request = { view: 'trajectory', focus: { kind: 'tool-call', callId: 'call-1' } } as const
    store.actions.openView(request.view, request.focus)
    expect(JSON.parse(localStorage.getItem(`${VIEW_KEY}.${id}`)!)).toEqual({ view: request.view, viewRequest: request })
    const restored = createConversationStore().create(id)
    expect(restoredViewRequest(restored.getSnapshot().viewRequest)).toEqual(request)
  })

  it('preserves legacy View until changed and never falls back from a malformed new record', () => {
    const id = 'legacy-view' as SessionId
    const raw = JSON.stringify({ draft: 'unsent', view: 'chat', viewRequest: null })
    localStorage.setItem(`${KEY}.${id}`, raw)
    const store = createConversationStore().create(id)
    expect(store.getSnapshot()).toMatchObject({ draft: 'unsent', view: 'chat' })
    expect(localStorage.getItem(`${KEY}.${id}`)).toBe(raw)
    store.actions.setDraft('edited')
    expect(readConversationViewPreference(id)).toBe('chat')
    store.actions.setView('trajectory')
    expect(readConversationViewPreference(id)).toBe('trajectory')
    localStorage.setItem(`${VIEW_KEY}.${id}`, '{bad')
    expect(readConversationViewPreference(id)).toBeNull()
    expect(readConversationDraft(id).text).toBe('edited')
  })

  it('owns draft, selected View, and one-shot View requests', () => {
    const store = createConversationStore().create()
    expect(store.store.getSnapshot()).toEqual({ draft: '', view: null, viewRequest: null })

    store.actions.setDraft('hello')
    store.actions.setView('chat')
    expect(store.store.getSnapshot()).toEqual({
      draft: 'hello',
      view: 'chat',
      viewRequest: null,
    })

    store.actions.openView('trajectory', { kind: 'tool-call', callId: 'call-1' })
    expect(store.store.getSnapshot()).toMatchObject({
      view: 'trajectory',
      viewRequest: { view: 'trajectory', focus: { kind: 'tool-call', callId: 'call-1' } },
    })
    store.actions.completeViewRequest()
    expect(store.store.getSnapshot().viewRequest).toBeNull()
  })

  it('drops a restored View request whose focus has no kind tag', () => {
    localStorage.setItem(`${KEY}.legacy`, JSON.stringify({
      draft: '', view: 'trajectory', viewRequest: { view: 'trajectory', focus: 'call-1' },
    }))
    const legacy = createConversationStore().create('legacy')
    expect(restoredViewRequest(legacy.store.getSnapshot().viewRequest)).toBeNull()
    for (const malformed of [null, 'trajectory', { focus: { kind: 'tool-call' } }, { view: 'trajectory' }, { view: 'trajectory', focus: null }, { view: 'trajectory', focus: { callId: 'x' } }]) {
      expect(restoredViewRequest(malformed)).toBeNull()
    }
    const request = { view: 'trajectory', focus: { kind: 'request', turn: 3, step: 2 } }
    expect(restoredViewRequest(request)).toBe(request)
  })

  it('persists per Session scope and clears the persisted value', () => {
    const first = createConversationStore().create('sess-1')
    first.actions.setDraft('draft for one')
    first.actions.setView('chat')
    expect(localStorage.getItem(`${KEY}.sess-1`)).not.toBeNull()
    expect(localStorage.getItem(`${KEY}.sess-2`)).toBeNull()

    const restored = createConversationStore().create('sess-1')
    expect(restored.store.getSnapshot()).toMatchObject({
      draft: 'draft for one',
      view: 'chat',
    })

    first.clearPersisted()
    expect(localStorage.getItem(`${KEY}.sess-1`)).toBeNull()
    expect(localStorage.getItem(`${VIEW_KEY}.sess-1`)).toBeNull()
  })

  it('creates independent live instances', () => {
    const handle = createConversationStore()
    const first = handle.create()
    const second = handle.create()
    first.actions.setDraft('only first')
    expect(second.store.getSnapshot().draft).toBe('')
  })

  it('reads only a usable persisted View preference', () => {
    const sessionId = 'sess-1' as SessionId
    const store = createConversationStore().create(sessionId)
    store.actions.setView('trajectory')
    expect(readConversationViewPreference(sessionId)).toBe('trajectory')

    localStorage.setItem(`${VIEW_KEY}.${sessionId}`, '{invalid')
    expect(readConversationViewPreference(sessionId)).toBeNull()
  })

  it('restores structured references from the Session store and persists their removal', () => {
    const sessionId = 'structured' as SessionId
    const draft: DraftSnapshot = {
      text: '🙂 @file @file',
      references: [3, 9].map(offset => ({
        source: 'reference', ref: '@file', label: 'file', appearance: 'file',
        clipboardText: '@file', offset, length: 5, invalid: true,
      })),
    }
    const store = createConversationStore().create(sessionId)
    store.actions.setDraft(draft)
    store.actions.setView('trajectory')

    expect(JSON.parse(localStorage.getItem(`${KEY}.${sessionId}`)!)).toEqual({
      draft, view: null, viewRequest: null,
    })
    expect(JSON.parse(localStorage.getItem(`${VIEW_KEY}.${sessionId}`)!)).toEqual({
      view: 'trajectory', viewRequest: null,
    })
    expect(readConversationDraft(sessionId)).toEqual(draft)
    expect(createConversationStore().create(sessionId).getSnapshot().draft).toEqual(draft)
    expect(readConversationDraft('another-session' as SessionId)).toEqual({ text: '', references: [] })

    store.actions.setDraft({ text: '', references: [] })
    expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
    expect(createConversationStore().create(sessionId).getSnapshot().draft).toEqual({ text: '', references: [] })
    expect(readConversationViewPreference(sessionId)).toBe('trajectory')
  })

  it('reads a legacy draft without rewriting the saved record', () => {
    const sessionId = 'legacy' as SessionId
    const raw = JSON.stringify({ draft: '🙂 draft\nsecond line', view: 'chat' })
    localStorage.setItem(`${KEY}.${sessionId}`, raw)
    expect(readConversationDraft(sessionId)).toEqual({ text: '🙂 draft\nsecond line', references: [] })
    expect(localStorage.getItem(`${KEY}.${sessionId}`)).toBe(raw)
  })

  it.each(['null', '42', '"text"', '[]', '{}', '{invalid'])('ignores unusable saved records: %s', (raw) => {
    const sessionId = 'invalid-record' as SessionId
    localStorage.setItem(`${KEY}.${sessionId}`, raw)
    expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
    expect(readConversationViewPreference(sessionId)).toBeNull()
    expect(localStorage.getItem(`${KEY}.${sessionId}`)).toBe(raw)
  })

  it.each([
    null,
    42,
    { text: 'missing references' },
    { text: '@entry', references: [{
      source: 'reference', ref: '@entry', label: 'entry', clipboardText: '@entry', offset: 1, length: 6,
    }] },
  ])('ignores an invalid saved draft while retaining a usable View: %j', (draft) => {
    const sessionId = 'invalid-draft' as SessionId
    localStorage.setItem(`${KEY}.${sessionId}`, JSON.stringify({ draft, view: 'chat' }))
    expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
    expect(readConversationViewPreference(sessionId)).toBe('chat')
  })

  it.each([{}, { view: null }, { view: 7 }])('reads a draft independently of an unusable View: %j', (view) => {
    const sessionId = 'invalid-view' as SessionId
    localStorage.setItem(`${KEY}.${sessionId}`, JSON.stringify({ draft: 'saved', ...view }))
    expect(readConversationDraft(sessionId)).toEqual({ text: 'saved', references: [] })
    expect(readConversationViewPreference(sessionId)).toBeNull()
  })

  it('returns empty preferences for a missing record', () => {
    const sessionId = 'missing' as SessionId
    expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
    expect(readConversationViewPreference(sessionId)).toBeNull()
  })

  it('returns empty preferences when browser storage is absent', () => {
    vi.stubGlobal('localStorage', undefined)
    try {
      const sessionId = 'unavailable' as SessionId
      expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
      expect(readConversationViewPreference(sessionId)).toBeNull()
    } finally { vi.unstubAllGlobals() }
  })

  it('returns empty preferences when browser storage denies access', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError')
    })
    try {
      const sessionId = 'denied' as SessionId
      expect(readConversationDraft(sessionId)).toEqual({ text: '', references: [] })
      expect(readConversationViewPreference(sessionId)).toBeNull()
      expect(read.mock.calls).toEqual([[`${KEY}.${sessionId}`], [`${VIEW_KEY}.${sessionId}`]])
    } finally { read.mockRestore() }
  })
})
