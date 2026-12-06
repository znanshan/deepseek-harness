import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'

interface InboxIdentity {
  readonly id: string
  readonly source: { readonly kind: string }
  readonly content: UserMessage['content']
}

interface InboxSplice {
  readonly start: number
  readonly removedCount?: number
  readonly inserted: readonly InboxIdentity[]
  readonly outcome?: 'canceled'
}

interface PendingSnapshot {
  readonly kind: 'snapshot'
  readonly ids: readonly InboxIdentity[]
  readonly knownPrefix: boolean
}

interface PendingSplice {
  readonly kind: 'splice'
  readonly previous: PendingState
  readonly start: number
  readonly removedCount: number
  readonly inserted: readonly InboxIdentity[]
}

type PendingState = PendingSnapshot | PendingSplice

/** Persistent Inbox state after one durable Inbox splice. */
export interface InboxState {
  /** Persistent splice chain materialized only when a batch is claimed. */
  readonly pending: PendingState
  /** Message ids in the current claim, shared until the next claim. */
  readonly currentClaimed: ReadonlySet<string>
  readonly claimSeq: number
  /**
   * First human message id of the current claim in Inbox order; undefined
   * when the claim took no human message. The AgentLoop logs a claim's
   * messages in this order, so this message is the claim's first steering row.
   */
  readonly firstClaimedHuman: string | undefined
  /** Exact human claims in this turn not yet observed as transcript rows. */
  readonly unpresented: readonly UnpresentedInput[]
}

/** A claim coordinate and effective input, not an execution receipt. */
export interface UnpresentedInput {
  readonly messageId: string
  readonly claimSeq: number
  readonly content: UserMessage['content']
}

const EMPTY_PENDING: PendingState = { kind: 'snapshot', ids: [], knownPrefix: true }
const EMPTY_CURRENT_CLAIMED: ReadonlySet<string> = new Set()
const EMPTY_UNPRESENTED: readonly UnpresentedInput[] = []
const EMPTY_STATE: InboxState = {
  pending: EMPTY_PENDING, currentClaimed: EMPTY_CURRENT_CLAIMED,
  claimSeq: -1, firstClaimedHuman: undefined, unpresented: EMPTY_UNPRESENTED,
}

function materializePending(state: PendingState): { pending: InboxIdentity[]; knownPrefix: boolean } {
  const splices: PendingSplice[] = []
  let current = state
  while (current.kind === 'splice') {
    splices.push(current)
    current = current.previous
  }
  const pending = [...current.ids]
  let knownPrefix = current.knownPrefix
  for (const splice of splices.reverse()) {
    knownPrefix &&= splice.start >= 0 && splice.start + splice.removedCount <= pending.length
    pending.splice(splice.start, splice.removedCount, ...splice.inserted)
  }
  return { pending, knownPrefix }
}

function withoutUnpresented(state: InboxState, ids: readonly string[]): InboxState {
  if (!state.unpresented.some(input => ids.includes(input.messageId))) return state
  return { ...state, unpresented: state.unpresented.filter(input => !ids.includes(input.messageId)) }
}

function withoutInserted(
  claimed: ReadonlySet<string>,
  inserted: readonly InboxIdentity[],
): ReadonlySet<string> {
  let next: Set<string> | undefined
  for (const { id } of inserted) {
    if (!claimed.has(id)) continue
    next ??= new Set(claimed)
    next.delete(id)
  }
  return next ?? claimed
}

/**
 * Apply one Inbox splice under the AgentLoop's durable event ordering.
 * An entered claim logs its complete message batch before another claim; a
 * rejected claim logs no messages, so only the current claim can classify a
 * later `user/message`.
 */
function applySplice(
  previous: InboxState,
  splice: InboxSplice,
  seq: number,
): InboxState {
  const priorPending = previous.pending
  const inserted = splice.inserted
  const removedCount = splice.removedCount ?? 0
  if (removedCount > 0 && splice.outcome !== 'canceled') {
    const { pending, knownPrefix } = materializePending(priorPending)
    const exact = knownPrefix && splice.start >= 0 && splice.start + removedCount <= pending.length
    const removed = pending.splice(splice.start, removedCount, ...inserted)
    return {
      pending: { kind: 'snapshot', ids: pending, knownPrefix: exact },
      currentClaimed: new Set(removed.map(message => message.id)),
      claimSeq: seq,
      firstClaimedHuman: removed.find(message => message.source.kind === 'user')?.id,
      unpresented: exact && inserted.length === 0
        ? [...previous.unpresented, ...removed.filter(message => message.source.kind === 'user' && Array.isArray(message.content))
          .map(message => ({ messageId: message.id, claimSeq: seq, content: message.content }))]
        : previous.unpresented,
    }
  }
  const currentClaimed = withoutInserted(
    previous.currentClaimed,
    inserted,
  )
  return {
    pending: {
      kind: 'splice',
      previous: priorPending,
      start: splice.start,
      removedCount,
      inserted,
    },
    currentClaimed,
    claimSeq: previous.claimSeq,
    firstClaimedHuman: previous.firstClaimedHuman,
    unpresented: previous.unpresented,
  }
}

function inboxDefinition(target: 'next-step' | 'next-turn'): ConversationNodeDefinition<InboxState> {
  const kind = `inbox-${target}`
  return {
    kind,
    match: event => event.type === 'agent/inbox/spliced' || event.type === 'turn/start'
      || (event.type === 'user/message' && event.surfaceOp === 'append')
      ? { id: String(event.seq), role: 'start' } : null,
    start: (_context, match, reader) => {
      const previous = reader.previous<InboxState>(kind)?.state ?? EMPTY_STATE
      const event = match.event
      if (event.type === 'turn/start') {
        return previous.unpresented.length === 0 ? previous : { ...previous, unpresented: EMPTY_UNPRESENTED }
      }
      if (event.type === 'user/message') return withoutUnpresented(previous, [String(event.data.id)])
      if (event.type !== 'agent/inbox/spliced') throw new Error('inbox start requires a splice, turn start, or user message')
      const state = withoutUnpresented(previous, event.data.inserted.map(message => message.id))
      return event.data.target === target ? applySplice(state, event.data, event.seq) : state
    },
    update: context => context.state,
    publication: () => 'none',
  }
}

/** Persistent next-step claims identify messages admitted into a running Turn. */
export const nextStepInboxDefinition = inboxDefinition('next-step')

/** Persistent next-turn claims identify messages that wake a new Turn. */
export const nextTurnInboxDefinition = inboxDefinition('next-turn')

/**
 * Register the Inbox state used by Chat message classification.
 * @param ctx - owning UI Conversation context.
 */
export function registerInboxConversationNodes(ctx: Context): void {
  ctx.uiConversation.events.register(nextStepInboxDefinition)
  ctx.uiConversation.events.register(nextTurnInboxDefinition)
}
