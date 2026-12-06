/** Session commands whose activation policy is explicit at each Remote method. */

import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { continuationProjectionDefinition, type ContinuationState } from './continuation.ts'

import { modelAvailable } from './catalog.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, ModelSelection as AgentModelSelection } from '@deepseek-ai/dsh-agent'
import { AttachmentError } from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentAdmissionPart,
} from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId, StagedAttachment } from '@deepseek-ai/dsh-client-file-upload/types'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import {
  type ReasoningEffortId, createUserMessage, freezeMessage,
} from '@deepseek-ai/dsh-llm'
import type { MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import { interruptedTurnClosers, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { promptProofInput } from './prompt-proof.ts'
import { RemoteError, remoteErrorOf, type RemoteAccessResource } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionPresetConflict,
  ApiSessionSubagentOwnership,
  apiSessionSubagentOwnershipError,
  hasApiSessionSubagentOwner,
  type ApiSessionCreateRequest,
  type ApiSessionCreateEffect,
  type ApiSessionCreated,
} from './agent.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionCreateRequest,
  SessionCreateValue,
  SessionForkRequest,
  SessionForkValue,
  SessionPromptRequest,
  SessionPromptReconcileRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionRequestId,
} from './types.ts'

type PromptContentCandidate =
  | SessionPromptRequest['content'][number]
  | Extract<SessionUpdateQueueRequest['action'], { readonly kind: 'edit' }>['content'][number]

/**
 * Whether prompt content carries non-whitespace text or an attachment.
 * @param content - submitted or edited prompt parts.
 * @returns whether any part supplies ordinary prompt content.
 */
export function hasPromptContent(content: readonly PromptContentCandidate[]): boolean {
  return content.some(part => part.type !== 'text' || part.text.trim().length > 0)
}

const MAX_RECONCILIATION_EVENTS = 100_000
const MAX_RECONCILIATION_STORED_BYTES = 64 * 1024 * 1024

type PromptInsertionIndex = {
  messages: Set<MessageId>
  requests: Map<SessionRequestId, OriginalPromptInsertion | null>
}

/** Only the first non-inherited occurrence owns a request identity. */
function recordPromptInsertions(index: PromptInsertionIndex, events: readonly SessionEvent[], inherited: SessionLogOffset): void {
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') continue
    const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : [event.data]
    for (const message of messages) {
      if (index.messages.has(message.id)) continue
      index.messages.add(message.id)
      if (event.seq < inherited) continue
      const source = message.source
      if ((source.kind === 'user' || source.kind === 'retry') && 'rpcId' in source) {
        index.requests.set(source.rpcId, index.requests.has(source.rpcId) ? null : { source, messageId: message.id, event })
      }
    }
  }
}

type CommandAdmission = (effect: unknown) => boolean

interface OriginalPromptInsertion {
  readonly source: MessageSource
  readonly messageId: MessageId
  readonly event: SessionEvent
}

/**
 * Resolve the omitted-`atSeq` default to the latest completed-turn prefix,
 * including standalone events before the next turn begins.
 */
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): SessionSeq | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

/** Versioned original ordered wire intent, before receipt resolution or editing. */
function promptRequestProof(request: SessionPromptRequest): string {
  return 'v1:' + createHash('sha256').update(promptProofInput(request)).digest('hex')
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Trusted local handler for explicitly addressed routed cancellation.
     * @param payload.source - current public Agent holding the original input.
     * @param payload.message - exact original non-inherited Human message.
     * @param payload.authorize - recheck the same observed effect immediately before execution.
     * @returns true after a matching operation takes effect.
     * @mode bail
     */
    'session/targeted-cancel'(payload: { source: Agent; message: UserMessage; authorize(): boolean }): true | undefined
  }
}

/** Implements Session business commands delegated by the Session Controller Remote service. */
export class SessionCommandController {
  /** First-insertion facts cached per exact Session; the log remains the recovery source. */
  private readonly promptReceipts = new WeakMap<Session, {
    offset: SessionLogOffset
    messages: Set<MessageId>
    requests: Map<SessionRequestId, OriginalPromptInsertion | null>
  }>()

  private continuation!: ProjectionHandle<ContinuationState>
  private reconcilingPrompt = false

  /** Register complete-history empty-prompt eligibility. @returns when command admission is ready. */
  async initialize(): Promise<void> {
    this.continuation = await this.ctx.sessionProjections.register(continuationProjectionDefinition)
  }

  /**
   * @param ctx - Host context carrying Agent, model, attachment, title, and Workspace services.
   * @param agents - sole owner of create, resume, and Agent composition.
   * @param defaultCwd - project directory used when create names neither a Workspace nor a cwd.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
    private readonly defaultCwd: string,
  ) {}

  /**
   * Create one ordinary Session for a new conversation, reusing the named
   * blank Session while it is an unarchived member of the requested Workspace.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @param admission - invocation-bound authorization for the concrete create or reuse effect.
   * @returns the created or reused Session identity and its preset when configured.
   */
  async create(request: SessionCreateRequest, admission?: ApiSessionCreateRequest['admission']): Promise<SessionCreateValue> {
    if (request.workspaceId !== undefined && request.cwd !== undefined) {
      throw new RemoteError('gateway/bad-request', 'session.create accepts workspaceId or cwd, not both', {})
    }
    let workspace: Workspace | undefined
    if (request.workspaceId !== undefined) {
      workspace = this.ctx.workspaceRegistry.get(request.workspaceId)
      if (workspace === undefined) {
        throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
          workspaceId: request.workspaceId,
        })
      }
    }
    const cwd = workspace?.path ?? request.cwd ?? this.defaultCwd
    const observe = admission?.observe
    const qualifiedAdmission: ApiSessionCreateRequest['admission'] = admission === undefined || observe === undefined ? admission : {
      ...admission,
      observe: (resource: RemoteAccessResource, effect: ApiSessionCreateEffect) => {
        const current = (): boolean => workspace === undefined
          || this.ctx.workspaceRegistry.get(workspace.id) === workspace && workspace.path === cwd
        const check = (): void => {
          if (current()) return
          throw new RemoteError('remote-access/denied', 'Session placement is unavailable', { action: 'session/create', reason: 'no-allow' })
        }
        check()
        if (workspace !== undefined) admission.admit({ kind: 'workspace', id: workspace.id })
        observe(resource, { ...effect, ...(workspace === undefined ? {} : { workspace }) })
        check()
      },
    }
    let created: ApiSessionCreated
    try {
      created = await this.agents.createSession({
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        cwd,
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
        ...(qualifiedAdmission === undefined ? {} : { admission: qualifiedAdmission }),
        reusable: sessionId => !this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
          && (workspace === undefined || workspace.sessionIds.includes(sessionId)),
      })
    } catch (error) {
      this.rejectCreation(error)
    }
    const sessionId = created.agent.id
    if (workspace !== undefined) {
      try {
        if (qualifiedAdmission?.observe === undefined) await workspace.attachSession(sessionId)
        else {
          const source = request.sessionId === sessionId ? 'live-reuse' : 'mint'
          await workspace.attachSession(sessionId, () => {
            if (this.ctx.agents.get(sessionId) !== created.agent || this.ctx.sessions.get(sessionId) !== created.agent.session) {
              throw new RemoteError('remote-access/denied', 'Session attachment is unavailable', { action: 'session/create', reason: 'no-allow' })
            }
            qualifiedAdmission.observe?.(source === 'mint' ? { kind: 'global' } : { kind: 'session', id: sessionId }, {
              kind: 'session-create-attach', source, session: created.agent.session, cwd, agentPreset: created.agentPreset,
            })
          })
        }
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId, workspaceId: workspace.id },
        )
      }
    }
    return { sessionId, ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }) }
  }

  /**
   * Validate and record one Session model selection; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection recorded for the Session, without waiting for default persistence.
   */
  async selectModel(
    request: SessionSelectModelRequest, maySaveDefault: (session: Session, selected: AgentModelSelection) => boolean = () => true,
    admit?: CommandAdmission,
  ): Promise<SessionSelectModelValue> {
    const agent = admit === undefined ? await this.resolveAgent(request.sessionId) : this.ctx.agents.get(request.sessionId)
    if (agent === undefined) return this.commandDenied('session/selectModel')
    const selected: AgentModelSelection = {
      provider: request.provider,
      model: request.model,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(request.reasoningEffort) }),
    }
    const check = (): void => this.checkCommand(agent, 'session/selectModel', admit, { kind: 'session-model', session: agent.session, selected })
    check()
    return this.agents.serializeImageAdmission(agent, async () => {
      try {
        check()
        await this.requireModel(request)
        check()
        await this.ctx.llm.resolveCallConfig(selected)
        check()
        agent.model.select(selected)
        if ((admit === undefined || this.currentCommandAgent(agent)) && maySaveDefault(agent.session, selected)
          && (admit === undefined || this.currentCommandAgent(agent))) {
          void this.ctx.agentDefaultModel.saveSelection(selected).catch((error: unknown) => {
            this.ctx.logger.warn(
              `session-controller: model selection changed for the Session but the default was not saved: ${String(error)}`,
            )
          })
        }
        return { selected: { ...selected } }
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'session/model-unavailable',
          error instanceof Error ? error.message : String(error),
          { provider: request.provider, model: request.model },
        )
      }
    })
  }

  /**
   * Normalize and append a user-owned Session title.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  async rename(request: SessionRenameRequest, admit?: CommandAdmission): Promise<SessionRenameValue> {
    const agent = admit === undefined ? await this.resolveAgent(request.sessionId) : this.ctx.agents.get(request.sessionId)
    if (agent === undefined) return this.commandDenied('session/rename')
    this.checkCommand(agent, 'session/rename', admit, { kind: 'session-rename', session: agent.session })
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) {
      throw new RemoteError('gateway/internal', 'renaming is unavailable: this deployment mounts no session-title service', {})
    }
    try {
      const accepted = titles.rename(agent.session, request.title)
      return { title: accepted.title, seq: accepted.eventSeq }
    } catch (error) {
      if (error instanceof SessionTitleInvalidError) {
        throw new RemoteError('session/title-invalid', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `failed to rename session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
  }

  /**
   * Create a new ordinary Session from an exact event prefix. An explicit
   * `atSeq` is the inclusive cut; an omitted value selects the latest
   * completed-turn prefix. An open cut receives synthetic fork closers. A
   * `side` child records the source Session as its `parentSession`.
   * @param request - source Session, optional exact event boundary, and optional child origin.
   * @param admit - Host-owned authorization of concrete fork resources.
   * @param signal - caller cancellation before the durable fork effect.
   * @returns the new Session identity.
   */
  async fork(request: SessionForkRequest, admit?: (resources: readonly RemoteAccessResource[]) => void, signal?: AbortSignal): Promise<SessionForkValue> {
    const resources: RemoteAccessResource[] = [{ kind: 'session', id: request.sessionId }, { kind: 'global' }]
    admit?.(resources)
    let atSeq: ReturnType<typeof SessionSeq> | undefined
    try {
      atSeq = request.atSeq === undefined ? undefined : SessionSeq(request.atSeq)
    } catch {
      throw new RemoteError('gateway/bad-request', 'atSeq must be a non-negative safe integer', {})
    }
    // The Remote request is untrusted wire input, so a value outside the declared type is rejected here.
    const origin: string | undefined = request.origin
    if (origin !== undefined && origin !== 'side') {
      throw new RemoteError('gateway/bad-request', 'origin must be "side"', {})
    }
    if ((request.allowMigration === false || admit !== undefined) && this.ctx.sessions.get(request.sessionId) === undefined) {
      const stored = await this.ctx.get('sessionPersistence')?.stat(request.sessionId)
      if (stored?.formatStatus === 'migration-required' && this.ctx.sessions.get(request.sessionId) === undefined) {
        throw new RemoteError('session/migration-required', 'Open the source Session to complete migration before forking', {
          sessionId: request.sessionId,
        })
      }
    }
    let observed: SessionObservation
    admit?.(resources)
    try {
      observed = await this.ctx.sessionQuery.observeSession(request.sessionId, signal === undefined ? {} : { signal })
    } catch (error) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
          sessionId: request.sessionId,
        })
      }
      throw new RemoteError(
        'gateway/internal',
        `fork source unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    using source = observed
    let presetId = this.agents.presetForObservation(source)
    const refuse = (): never => {
      throw new RemoteError('remote-access/denied', 'Fork is unavailable', { action: 'session/fork', reason: 'no-allow' })
    }
    if (admit !== undefined) {
      presetId ??= this.ctx.get('agentPresets')?.defaultId
      if (presetId === undefined) return refuse()
      resources.push({ kind: 'agentPreset', id: presetId })
      admit(resources)
    }
    // A side child of a subagent would inherit the delegated approval policy and preset without the delegation.
    if (request.origin === 'side' && source.header.origin === 'subagent') {
      throw new RemoteError('gateway/bad-request', 'a subagent Session cannot be the source of a side conversation', {})
    }
    // Side conversations do not nest: every side conversation's source is the main conversation that lists it.
    if (request.origin === 'side' && source.header.origin === 'side') {
      throw new RemoteError('gateway/bad-request', 'a side conversation cannot be the source of another side conversation', {})
    }
    const boundary = atSeq ?? latestCompletedPrefixBoundary(source.events)
    if (boundary === undefined || source.events[boundary]?.seq !== boundary) {
      throw new RemoteError(
        'session/fork-unavailable',
        request.atSeq === undefined
          ? `session "${request.sessionId}" has no completed turn to fork from`
          : `event ${String(request.atSeq)} does not exist in session "${request.sessionId}" (last seq: ${String(source.events.at(-1)?.seq ?? 'none')})`,
        { sessionId: request.sessionId },
      )
    }
    let workspace: Workspace | undefined
    try {
      workspace = await this.forkWorkspace(source.header)
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to resolve fork workspace for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const childId = brandString<SessionId>(`session-${randomUUID()}`)
    const composition = await this.agents.composeAgent(presetId, admit !== undefined)
    if (admit !== undefined && composition.agentPreset !== presetId) return refuse()
    // SessionData.fork creates the durable child and seed. Recheck before that effect.
    admit?.(resources)
    signal?.throwIfAborted()
    try {
      const { provider, model } = this.ctx.agentDefaultModel.currentSelection()
      const agents = this.ctx.agents
      const child = await source.data.fork(childId, {
        at: boundary,
        meta: {
          // A side conversation records its source so the source can list its side conversations.
          ...(request.origin === 'side' ? { origin: request.origin, parentSession: request.sessionId } : {}),
          ...(composition.agentPreset === undefined
            ? {}
            : { agentPreset: composition.agentPreset }),
        },
      })
      await agents.createFromData(child, {
        mode: 'create',
        agentOptions: { provider, model },
        setup: composition.setup,
      })
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to fork session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(childId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId: childId, workspaceId: workspace.id },
        )
      }
    }
    return { sessionId: childId }
  }

  /**
   * Admit one prompt after Agent and attachment validation; the Remote method
   * has already validated the content and built the durable message source.
   * @param request - Session identity, prompt content, and delivery mode.
   * @param source - caller metadata recorded on the accepted ordinary or retry user message.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  async prompt(
    request: SessionPromptRequest, source: MessageSource, admitTarget?: CommandAdmission, signal?: AbortSignal,
  ): Promise<SessionPromptValue> {
    if ((source.kind !== 'user' && source.kind !== 'retry') || !('rpcId' in source)
      || source.rpcId !== request.requestId || (source.kind === 'retry') !== (request.content.length === 0)) {
      throw new RemoteError('gateway/internal', 'invalid prompt source identity', {})
    }
    const acceptedSource = { ...source, requestProof: promptRequestProof(request) }
    const persistenceIdentity = this.ctx.get('sessionPersistence')?.identity
    const requireDurability = request.durability === 'required'
    const unknown = (): RemoteError => new RemoteError('session/request-unknown', 'original prompt durability cannot be established', {})
    if (requireDurability && persistenceIdentity === undefined) throw unknown()
    // Qualified callers require a live ordinary Agent and fresh queue input.
    // Receipt consumption has its own observed effect; inline images, cold
    // activation and continuation remain outside this admission.
    const usesReceipts = request.content.some(part => part.type === 'file')
    if (admitTarget !== undefined && (request.mode !== 'queue' || request.content.length === 0
      || request.content.some(part => part.type !== 'text' && part.type !== 'file')
      || (usesReceipts && (!('principal' in source) || source.principal === undefined)))) return this.commandDenied('session/prompt')
    const agent = admitTarget === undefined ? await this.resolveAgent(request.sessionId) : this.ctx.agents.get(request.sessionId)
    if (agent === undefined) return this.commandDenied('session/prompt')
    const checkTarget = (): void => this.checkCommand(agent, 'session/prompt', admitTarget, {
      kind: usesReceipts ? 'session-prompt-attachments' : 'session-prompt', session: agent.session,
    })
    const beforeWrite = (): boolean => {
      signal?.throwIfAborted()
      checkTarget()
      if (requireDurability && this.ctx.get('sessionPersistence')?.identity !== persistenceIdentity) throw unknown()
      const original = this.findPromptRequest(agent.session, request.requestId)
      if (original !== undefined && admitTarget !== undefined) this.commandDenied('session/prompt')
      return this.matchPromptRequest(original, acceptedSource)
    }
    const confirm = (): Promise<SessionPromptValue> => requireDurability
      ? this.confirmPrompt(agent, request.requestId, acceptedSource, acceptedSource.requestProof, persistenceIdentity, checkTarget, signal)
      : Promise.resolve({ accepted: true })
    if (beforeWrite()) return confirm()
    if (request.content.length === 0) {
      try {
        await agent.runMaintenance(() => {
          if (beforeWrite()) return Promise.resolve({ accepted: true as const })
          const inbox = agent.inbox
          if (request.mode !== 'queue' || this.continuation.stateOf(agent.session).ending === null
            || inbox.nextTurn.length > 0 || inbox.nextStep.some(message => message.source.kind === 'user')) {
            throw new RemoteError('session/agent-busy', 'generation continuation is unavailable', { reason: 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT' })
          }
          agent.followup(createUserMessage({ content: [], source: acceptedSource }))
          return Promise.resolve({ accepted: true as const })
        })
      } catch (error: unknown) {
        if (beforeWrite()) return confirm()
        if (remoteErrorOf(error) !== undefined) throw error
        const reason = String(error)
        throw new RemoteError('session/agent-busy', `generation continuation was not accepted: ${reason}`, { reason })
      }
      return confirm()
    }
    const principal = 'principal' in source ? source.principal : undefined
    const admission = resolvePromptFileReceipts(
      request.content,
      receiptId => this.ctx.fileUploads.resolve(agent, receiptId, principal),
    )
    // Encoded images and image upload receipts both make an image prompt.
    const hasImage = admission.content.some(part => part.type === 'image')
    const admit = async (): Promise<SessionPromptValue> => {
      try {
        if (beforeWrite()) return { accepted: true }
        if (hasImage) {
          const current = agent.model.current()
          if (current !== undefined) {
            const model = await this.ctx.llm.resolveModelInfo(current.provider, current.model)
            if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
              throw new RemoteError(
                'session/attachment-invalid',
                `Model "${current.model}" does not support image input.`,
                { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
              )
            }
          }
        }
        const content = await this.ctx.attachments.admitPromptContent(admission.content)
        if (beforeWrite()) return { accepted: true }
        const message: UserMessage = createUserMessage({ content, source: acceptedSource })
        if (this.ctx.agents.get(agent.id) !== agent) {
          throw new RemoteError(
            'session/not-found',
            `session "${agent.id}" was disposed during prompt admission`,
            { sessionId: agent.id },
          )
        }
        using binding = this.ctx.fileUploads.bindPrompt(agent, admission.receiptIds, request.requestId, principal)
        checkTarget()
        if (request.mode === 'steer') agent.steer(message)
        else agent.followup(message)
        binding.commit()
      } catch (error) {
        if (admitTarget === undefined && beforeWrite()) return { accepted: true }
        if (remoteErrorOf(error) !== undefined) throw error
        if (error instanceof AttachmentError) {
          throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
        }
        const reason = String(error)
        throw new RemoteError('session/agent-busy', `prompt rejected: ${reason}`, { reason })
      }
      return { accepted: true }
    }
    await (hasImage ? this.agents.serializeImageAdmission(agent, admit) : admit())
    return confirm()
  }

  /** Reconcile the original input without replay, attachment resolution, or cold activation. */
  async reconcilePrompt(
    request: SessionPromptReconcileRequest, source: MessageSource, admit?: CommandAdmission, signal?: AbortSignal,
  ): Promise<SessionPromptValue> {
    if (this.reconcilingPrompt) throw new RemoteError('session/request-unknown', 'original prompt reconciliation is busy', {})
    this.reconcilingPrompt = true
    try {
      return await this.reconcileOriginal(request, source, admit, signal)
    } finally { this.reconcilingPrompt = false }
  }

  private async reconcileOriginal(
    request: SessionPromptReconcileRequest, source: MessageSource, admit?: CommandAdmission, signal?: AbortSignal,
  ): Promise<SessionPromptValue> {
    const unknown = (): RemoteError => new RemoteError('session/request-unknown', 'original prompt durability cannot be established', {})
    signal?.throwIfAborted()
    const agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      if (this.ctx.sessions.get(request.sessionId) !== undefined) throw unknown()
      return this.reconcileColdPrompt(request, source, admit, signal)
    }
    const check = (): void => this.checkCommand(agent, 'session/prompt', admit, { kind: 'session-prompt-reconcile', session: agent.session })
    check()
    if (agent.session.seq > MAX_RECONCILIATION_EVENTS) throw unknown()
    const original = this.requireOriginalPrompt(this.findPromptRequest(agent.session, request.requestId), request, source, admit)
    const identity = this.ctx.get('sessionPersistence')?.identity
    if (identity === undefined) throw unknown()
    return this.confirmPrompt(agent, request.requestId, original.source, request.requestProof, identity, check, signal)
  }

  /** Confirm an exact cold original with a guarded current writer, without Agent activation or semantic repair. */
  private async reconcileColdPrompt(
    request: SessionPromptReconcileRequest, source: MessageSource, admit?: CommandAdmission, signal?: AbortSignal,
  ): Promise<SessionPromptValue> {
    const id = request.sessionId
    const persistence = this.ctx.get('sessionPersistence')
    const unknown = (): RemoteError => new RemoteError('session/request-unknown', 'original prompt durability cannot be established', {})
    if (persistence === undefined) throw unknown()
    const options = signal === undefined ? {} : { signal }
    const current = (): boolean => this.ctx.sessions.get(id) === undefined && this.ctx.agents.get(id) === undefined
      && this.ctx.get('sessionPersistence')?.identity === persistence.identity && !signal?.aborted
    const inspect = (events: readonly SessionEvent[], inherited: SessionLogOffset): OriginalPromptInsertion => {
      if (!current() || events.length > MAX_RECONCILIATION_EVENTS) throw unknown()
      const index: PromptInsertionIndex = { messages: new Set(), requests: new Map() }
      recordPromptInsertions(index, events, inherited)
      // A cold read is positive-only. Before actual writer qualification,
      // missing, ambiguous, conflicting or other-caller keys are all UNKNOWN.
      try { return this.requireOriginalPrompt(index.requests.get(request.requestId), request, source, admit) }
      catch { throw unknown() }
    }
    try {
      const snapshot = await persistence.stat(id, options)
      if (!current() || snapshot?.formatStatus !== 'current' || snapshot.header.origin === 'subagent'
        || snapshot.sizeBytes === undefined || snapshot.sizeBytes > MAX_RECONCILIATION_STORED_BYTES) throw unknown()
      await using writer = await persistence.open(id, 'write', { ...options, expectedCurrentRevision: snapshot.revision })
      if (!current() || !isDeepStrictEqual(writer.header, snapshot.header)) throw unknown()
      const read = await writer.read(0, MAX_RECONCILIATION_EVENTS + 1, options)
      const original = inspect(read.events, writer.inheritedEventCount)
      const session = this.ctx.sessions.prepareObservation(writer.header,
        [...read.events, ...interruptedTurnClosers(read.events)], writer.inheritedEventCount, read.eventState)
      const check = (): void => {
        if (!current()) throw unknown()
        if (admit !== undefined && !admit({ kind: 'session-prompt-reconcile', session, source: 'prepared' })) {
          this.commandDenied('session/prompt')
        }
        if (!current()) throw unknown()
      }
      check()
      await writer.flush(options)
      const confirmed = await writer.read(original.event.seq, 1, options)
      check()
      if (!isDeepStrictEqual(confirmed.events, [original.event])) throw unknown()
      await writer.close()
      check()
      return { accepted: true, durable: { messageId: original.messageId, seq: original.event.seq, requestProof: request.requestProof } }
    } catch (error) {
      const code = remoteErrorOf(error)?.code
      if (code === 'remote-access/denied' || code === 'session/request-conflict') throw error
      throw unknown()
    }
  }

  private requireOriginalPrompt(
    original: OriginalPromptInsertion | null | undefined,
    request: SessionPromptReconcileRequest, source: MessageSource, admit?: CommandAdmission,
  ): OriginalPromptInsertion {
    const unknown = (): RemoteError => new RemoteError('session/request-unknown', 'original prompt durability cannot be established', {})
    if (original == null || !('requestProof' in original.source) || !('rpcId' in source)
      || (original.source.kind !== 'user' && original.source.kind !== 'retry')
      || !/^v1:[a-f0-9]{64}$/.test(original.source.requestProof ?? '')) throw unknown()
    if (!isDeepStrictEqual(original.source, { ...source, kind: original.source.kind, requestProof: original.source.requestProof })) {
      if (admit !== undefined) return this.commandDenied('session/prompt')
      throw unknown()
    }
    if (request.requestProof !== original.source.requestProof) {
      throw new RemoteError('session/request-conflict', 'request key already identifies a different prompt', {})
    }
    return original
  }

  private async confirmPrompt(
    agent: Agent, requestId: SessionRequestId, acceptedSource: MessageSource, proof: string,
    persistenceIdentity: symbol | undefined, checkTarget: () => void, signal?: AbortSignal,
  ): Promise<SessionPromptValue> {
    const unknown = (): RemoteError => new RemoteError('session/request-unknown', 'original prompt durability cannot be established', {})
    // A failed or interrupted acknowledgement must not imply that the live
    // input was rejected. The original may already have been claimed.
    try {
      const session = agent.session
      const persistence = this.ctx.get('sessionPersistence')
      const original = this.findPromptRequest(session, requestId)
      signal?.throwIfAborted()
      if (original == null || !this.matchPromptRequest(original, acceptedSource)
        || persistence === undefined || persistence.identity !== persistenceIdentity) throw unknown()
      const confirmTarget = (): void => {
        signal?.throwIfAborted()
        checkTarget()
        if (this.ctx.get('sessionPersistence')?.identity !== persistenceIdentity
          || this.ctx.sessions.get(session.id) !== session || this.ctx.agents.get(agent.id) !== agent
          || this.findPromptRequest(session, requestId) !== original) throw unknown()
      }
      const receipt = (): SessionPromptValue => ({ accepted: true, durable: {
        messageId: original.messageId, seq: original.event.seq, requestProof: proof,
      } })
      // Backends without an exact routed readback use the bounded revision fallback.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!await this.ctx.sessions.flush(session)) throw unknown()
        if (attempt === 0 && await persistence.confirmRoutedEvent(session, original.event, signal) === true) {
          confirmTarget()
          return receipt()
        }
        const observedSeq = session.seq
        const before = await persistence.stat(session.id)
        if (before?.formatStatus !== 'current') throw unknown()
        {
          await using reader = await persistence.open(session.id, 'read')
          if (reader.inheritedEventCount !== session.inheritedEventCount
            || !isDeepStrictEqual({ ...reader.header, delegationDepth: reader.header.delegationDepth ?? 0 },
              { ...session.header, delegationDepth: session.header.delegationDepth ?? 0 })
            || !isDeepStrictEqual((await reader.read(original.event.seq, 1)).events, [original.event])) throw unknown()
        }
        // Do not acknowledge a matching row substituted into a different
        // physical generation between the initial barrier and readback.
        if (!await this.ctx.sessions.flush(session)) throw unknown()
        const after = await persistence.stat(session.id)
        confirmTarget()
        if (after?.formatStatus !== 'current') throw unknown()
        if (before.revision === after.revision) return receipt()
        // A live append can race the readback. Re-run the exact writer and
        // revision barriers within the bound; a revision change alone proves nothing.
        if (session.seq <= observedSeq) throw unknown()
      }
      throw unknown()
    } catch {
      throw unknown()
    }
  }

  /** Recover first input acceptance, including claimed or removed messages, from unseen log entries. */
  private findPromptRequest(session: Session, requestId: SessionRequestId): OriginalPromptInsertion | null | undefined {
    let receipts = this.promptReceipts.get(session)
    if (receipts === undefined) {
      receipts = { offset: SessionLogOffset(0), messages: new Set(), requests: new Map() }
      this.promptReceipts.set(session, receipts)
    }
    if (receipts.offset !== session.seq) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing prompt retry history read, retained for acceptance recovery.
      recordPromptInsertions(receipts, session.snapshotEvents(receipts.offset), session.inheritedEventCount)
      receipts.offset = session.seq
    }
    return receipts.requests.get(requestId)
  }

  private matchPromptRequest(original: OriginalPromptInsertion | null | undefined, source: MessageSource): boolean {
    if (original === undefined) return false
    if (original === null || !('requestProof' in original.source)
      || typeof original.source.requestProof !== 'string' || !/^v1:[a-f0-9]{64}$/.test(original.source.requestProof)) {
      throw new RemoteError('session/request-unknown', 'original prompt identity cannot be established', {})
    }
    if (!isDeepStrictEqual(original.source, source)) {
      throw new RemoteError('session/request-conflict', 'request key already identifies a different prompt', {})
    }
    return true
  }

  private async requireModel(selection: Pick<AgentModelSelection, 'provider' | 'model'>): Promise<void> {
    if (!await modelAvailable(this.ctx, selection)) {
      throw new RemoteError('session/model-unavailable', 'Select an available model before sending a message.',
        { provider: selection.provider, model: selection.model })
    }
  }

  /**
   * Read one durable image using the supplied reference without consulting Session history.
   * @param request - image reference and gateway permission scope; Session existence is not checked.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  async attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    try {
      const stored = await this.ctx.attachments.readImage(request.attachment)
      return {
        attachment: stored.ref,
        data: Buffer.from(stored.data).toString('base64'),
      }
    } catch (error) {
      if (error instanceof AttachmentError) {
        throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
      }
      throw new RemoteError('gateway/internal', 'Unable to read image attachment.', {})
    }
  }

  /**
   * Mutate one pending Inbox occurrence, restoring an ordinary cold Agent when needed.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  async updateQueue(request: SessionUpdateQueueRequest, admit?: CommandAdmission): Promise<SessionUpdateQueueValue> {
    if (admit !== undefined && request.action.kind !== 'edit' && request.action.kind !== 'remove') {
      return this.commandDenied('session/updateQueue')
    }
    if (request.action.kind === 'edit') {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- Remote callers can submit untyped JSON.
      if (request.action.content.some(block => block.type !== 'text')) {
        throw new RemoteError(
          'session/attachment-invalid',
          'queue edits accept text content only',
          { reason: 'QUEUE_EDIT_NON_TEXT' },
        )
      }
      if (!hasPromptContent(request.action.content)) {
        throw new RemoteError(
          'gateway/bad-request',
          'queue edit content must include non-whitespace text',
          {},
        )
      }
    }
    let agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      if (admit !== undefined) return this.commandDenied('session/updateQueue')
      const found = await this.agents.resolveAgent(request.sessionId)
      if ('error' in found) {
        if (found.error.code !== 'session/not-found') throw found.error
        throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
      }
      agent = found.agent
    }
    if (admit !== undefined && !this.currentCommandAgent(agent)) return this.commandDenied('session/updateQueue')
    if (hasApiSessionSubagentOwner(agent.session)) {
      const identity = this.ctx.sessionProjections
        .snapshot(agent.session, ['subagent'])
        .values.subagent
      if (identity?.mode !== 'continuable'
        || !agent.session.isOwnSeq(identity.seq)) {
        throw apiSessionSubagentOwnershipError(request.sessionId)
      }
    }
    const nextTurn = agent.inbox.nextTurn.find(message => message.id === request.itemId)
    const nextStep = agent.inbox.nextStep.find(message => message.id === request.itemId)
    const located = nextTurn === undefined
      ? nextStep === undefined ? undefined : { target: 'next-step' as const, message: nextStep }
      : { target: 'next-turn' as const, message: nextTurn }
    if (located === undefined) {
      if (admit !== undefined) return this.commandDenied('session/updateQueue')
      throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
    }
    const { target, message } = located
    if (admit !== undefined) {
      if (target !== 'next-turn' || nextStep !== undefined || message.content.length === 0
        || message.content.some(part => part.type !== 'text')) return this.commandDenied('session/updateQueue')
      this.checkCommand(agent, 'session/updateQueue', admit, { kind: 'session-queue', session: agent.session, message })
      if (agent.inbox.nextTurn.find(item => item.id === request.itemId) !== message
        || agent.inbox.nextStep.some(item => item.id === request.itemId)) return this.commandDenied('session/updateQueue')
    }
    if (request.action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
      throw new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId: request.itemId })
    }
    switch (request.action.kind) {
      case 'edit':
        agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({
          ...message,
          content: [...request.action.content],
        }))
        break
      case 'remove': {
        agent.inbox.remove(request.itemId)
        const source = message.source
        if (source.kind === 'user' && 'rpcId' in source) {
          this.ctx.fileUploads.retirePrompt(agent, source.rpcId, 'principal' in source ? source.principal : undefined)
        }
        break
      }
      case 'steer':
        agent.inbox.remove(request.itemId)
        agent.steer(message)
        break
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(request.action, 'queue action')
    }
    return { accepted: true }
  }

  /**
   * Cancel one live ordinary Agent while retaining pending inbox work.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  async cancel(request: SessionCancelRequest, admit?: CommandAdmission, signal?: AbortSignal): Promise<SessionCancelValue> {
    signal?.throwIfAborted()
    const agent = this.ctx.agents.get(request.sessionId)
    if (request.messageId !== undefined) return this.cancelTargeted(agent, request.messageId, admit, signal)
    if (admit !== undefined) {
      if (agent === undefined) return this.commandDenied('session/cancel')
      this.checkCommand(agent, 'session/cancel', admit, { kind: 'session-cancel', agent })
    }
    if (agent === undefined) {
      throw new RemoteError(
        'session/not-found',
        `session "${request.sessionId}" not found (not attached)`,
        { sessionId: request.sessionId },
      )
    }
    if (hasApiSessionSubagentOwner(agent.session)) {
      throw apiSessionSubagentOwnershipError(request.sessionId)
    }
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    return { accepted: true }
  }

  private async cancelTargeted(agent: Agent | undefined, messageId: MessageId, admit?: CommandAdmission, signal?: AbortSignal): Promise<SessionCancelValue> {
    const action = 'session/cancel'
    if (agent === undefined || !this.currentCommandAgent(agent)) return this.commandDenied(action)
    const session = agent.session
    const seq = session.seq
    const current = () => !signal?.aborted && this.currentCommandAgent(agent) && agent.session === session && session.seq === seq
    // The async snapshot is tied to this exact live history cut. A changed cut
    // must be observed again by a new request, never authorize stale input.
    const events = await session.readEvents(session.inheritedEventCount, seq)
    if (!current()) return this.commandDenied(action)
    const sources = events.filter(event =>
      event.type === 'user/message' && event.data.id === messageId && event.data.source.kind === 'user')
    const original = sources[0]
    if (sources.length !== 1 || original?.type !== 'user/message') return this.commandDenied(action)
    const message = original.data
    const effect = { kind: 'session-targeted-cancel', agent, message }
    this.checkCommand(agent, action, admit, effect)
    if (!current()) return this.commandDenied(action)
    let authorized = false
    let open = true
    const authorize = () => {
      if (!open || !current()) return false
      this.checkCommand(agent, action, admit, effect)
      if (!current()) return false
      authorized = true
      return true
    }
    try {
      const result = this.ctx.bail('session/targeted-cancel', { source: agent, message, authorize })
      if (result !== true || !authorized) return this.commandDenied(action)
      return { accepted: true }
    } finally {
      open = false
    }
  }

  private commandDenied(action: string): never {
    throw new RemoteError('remote-access/denied', 'Session command is unavailable', { action, reason: 'no-allow' })
  }

  private currentCommandAgent(agent: Agent): boolean {
    return this.ctx.agents.get(agent.id) === agent && this.ctx.sessions.get(agent.id) === agent.session
      && !hasApiSessionSubagentOwner(agent.session)
  }

  private checkCommand(agent: Agent, action: string, admit: CommandAdmission | undefined, effect: unknown): void {
    if (admit !== undefined && (!this.currentCommandAgent(agent) || !admit(effect) || !this.currentCommandAgent(agent))) {
      this.commandDenied(action)
    }
  }

  private async resolveAgent(sessionId: SessionId): Promise<Agent> {
    const found = await this.agents.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  private rejectCreation(error: unknown): never {
    if (remoteErrorOf(error) !== undefined) throw error
    if (error instanceof ApiSessionPresetConflict) {
      throw new RemoteError('agent-preset/conflict', error.message, {
        sessionId: error.sessionId,
        requestedPreset: error.requestedPreset,
      })
    }
    if (error instanceof ApiSessionCwdConflict) {
      throw new RemoteError('session/conflict', error.message, {
        sessionId: error.sessionId,
        requestedCwd: error.requestedCwd,
        ...(error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd }),
      })
    }
    if (error instanceof ApiSessionSubagentOwnership) {
      throw apiSessionSubagentOwnershipError(error.sessionId)
    }
    throw new RemoteError('gateway/internal', `failed to create session: ${String(error)}`, {})
  }

  private async forkWorkspace(source: SessionHeader): Promise<Workspace | undefined> {
    const workspaces = this.ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    // A subagent or side child that is not attached itself belongs with its creator's Workspace.
    if (direct !== undefined || source.parentSession === undefined) return direct
    const lineage = await this.ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }
}

/** Replace each file part with the file or image its staged receipt names. */
function resolvePromptFileReceipts(
  content: SessionPromptRequest['content'],
  staged: (receiptId: FileUploadReceiptId) => StagedAttachment | undefined,
): { readonly content: AttachmentAdmissionPart[]; readonly receiptIds: readonly FileUploadReceiptId[] } {
  const receiptIds = new Set<FileUploadReceiptId>()
  const resolved = content.map((part): AttachmentAdmissionPart => {
    if (part.type !== 'file') return part
    const attachment = staged(part.receiptId)
    if (attachment === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'File was not uploaded for this session.',
        { reason: 'FILE_NOT_STAGED' },
      )
    }
    receiptIds.add(part.receiptId)
    return attachment
  })
  return { content: resolved, receiptIds: [...receiptIds] }
}
