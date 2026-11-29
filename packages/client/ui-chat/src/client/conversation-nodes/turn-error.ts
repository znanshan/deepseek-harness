import type { Context } from '@deepseek-ai/cordis'
import type {
  ConversationContextReader, ConversationMatch, ConversationNodeContext, ConversationNodeDefinition, TurnErrorNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TurnEndReason } from '@deepseek-ai/dsh-session/types'
import { chatNode } from './common.ts'
import { displayFailure } from './event-projection.ts'
import type { InboxState, UnpresentedInput } from './inbox.ts'

/** Chat-local disclosure of claims without observed transcript rows. */
export interface TurnErrorChatData extends TurnErrorNode {
  /** The row reports missing transcript input, not a recorded failure. */
  readonly disclosureOnly?: true
  readonly unpresentedInputs?: readonly UnpresentedInput[]
}

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Terminal turn failure recorded on the turn's end reason. */
    'turn-error': TurnErrorChatData
  }
}

interface TurnErrorState {
  readonly turn: number
  readonly disclosureOnly?: true
  readonly unpresentedInputs?: readonly UnpresentedInput[]
  readonly failure?: {
    readonly seq: number
    readonly time: number
    readonly message: string
    readonly code?: string
  }
}

function lastStep(context: ConversationNodeContext<TurnErrorState>): number {
  const location = context.start?.location ?? context.matches[0]?.location
  if (location?.kind !== 'turn' && location?.kind !== 'step') return 0
  return location.turn.steps.at(-1)?.step ?? 0
}

/**
 * Failure shown for a turn ending: a recorded error, a sign-out cancellation,
 * or a turn that restart recovery closed because the DSH process exited mid-turn.
 */
function endFailure(reason: TurnEndReason): { readonly message: string; readonly code?: string } | undefined {
  switch (reason.kind) {
    case 'error':
      return reason.error
    case 'aborted':
      // User and parent cancellations show only the stopped turn summary.
      return reason.reason.kind === 'hook' && reason.reason.reason === 'deepseek-account/signed-out'
        ? { message: 'Stopped because you signed out of DeepSeek.', code: 'ACCOUNT_SIGNED_OUT' }
        : undefined
    case 'interrupted':
      return { message: 'The DSH process exited before this turn finished.', code: 'INTERRUPTED' }
    default:
      // Completed, blocked, max-tokens, forked, and plugin-merged endings have no failure row.
      return undefined
  }
}

function failureFrom(match: ConversationMatch): TurnErrorState['failure'] | undefined {
  if (match.event.type !== 'turn/end') return undefined
  const failure = endFailure(match.event.data.reason)
  if (failure === undefined) return undefined
  const display = displayFailure(failure)
  return {
    seq: match.event.seq,
    time: match.event.time,
    message: display.message,
    ...(display.code === undefined ? {} : { code: display.code }),
  }
}

function unpresentedInputs(match: ConversationMatch, reader: ConversationContextReader): readonly UnpresentedInput[] {
  const location = match.location
  if (location.kind !== 'turn' && location.kind !== 'step') return []
  const start = location.turn.start?.seq
  if (start === undefined) return []
  return ['inbox-next-step', 'inbox-next-turn'].flatMap(kind =>
    (reader.previous<InboxState>(kind)?.state.unpresented ?? [])
      .filter(input => input.claimSeq > start && input.claimSeq < match.event.seq),
  ).sort((a, b) => a.claimSeq - b.claimSeq)
}

/**
 * Terminal turn failure Definition. Retries run inside the failing turn, so the
 * turn's `llm/retry` history never suppresses this terminal row; the model-retry
 * node renders that history separately.
 */
export const turnErrorDefinition: ConversationNodeDefinition<TurnErrorState> = {
  kind: 'turn-error',
  target: 'chat',
  match: (event) => {
    if (event.type === 'turn/end' && (endFailure(event.data.reason) !== undefined
      || event.data.reason.kind === 'aborted' || event.data.reason.kind === 'blocked'
      || event.data.reason.kind === 'completed' || event.data.reason.kind === 'max-tokens')) {
      return { id: String(event.data.turn), role: 'start' }
    }
    return null
  },
  start: (_context, match, reader) => {
    if (match.event.type !== 'turn/end') throw new Error('turn-error start requires turn/end')
    const inputs = unpresentedInputs(match, reader)
    const recordedFailure = failureFrom(match)
    const failure = recordedFailure ?? (inputs.length > 0
      ? { seq: match.event.seq, time: match.event.time, message: '' }
      : undefined)
    return {
      turn: match.event.data.turn,
      ...(failure === undefined ? {} : { failure }),
      ...(recordedFailure === undefined && failure !== undefined ? { disclosureOnly: true as const } : {}),
      ...(inputs.length === 0 ? {} : { unpresentedInputs: inputs }),
    }
  },
  update: context => context.state,
  buildViewNode: (context) => {
    const state = context.state
    if (state?.failure === undefined) return null
    const failure = state.failure
    const node: TurnErrorChatData = {
      kind: 'turn-error',
      seq: failure.seq,
      time: failure.time,
      turn: state.turn,
      step: lastStep(context),
      message: failure.message,
      ...failure.code === undefined ? {} : { code: failure.code },
      ...state.disclosureOnly === undefined ? {} : { disclosureOnly: state.disclosureOnly },
      ...state.unpresentedInputs === undefined ? {} : { unpresentedInputs: state.unpresentedInputs },
    }
    return chatNode(context, 'turn-error', node.seq, node, { groupTree: 'turn' })
  },
}

/**
 * Register the terminal Turn-error business contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerTurnErrorConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(turnErrorDefinition)
}
