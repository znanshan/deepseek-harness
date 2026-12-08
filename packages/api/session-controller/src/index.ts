/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain, type MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService, principalOf, remoteErrorOf, type RemoteAccessResource } from '@deepseek-ai/dsh-typert-protocol'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import {
  ApiSessionAgentController,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController, hasPromptContent } from './commands.ts'
import { resolveSessionResource } from './session-resource.ts'
import { hasSessionImage } from './session-image.ts'
import { SessionControlController } from './control.ts'
import { HistoryController } from './history/controller.ts'
import { StateController } from './state/controller.ts'
import { WebController } from './web/controller.ts'
import { ApiSessionList } from './list.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionListRequest,
  SessionListValue,
  SessionEventsPage, SessionPageRequest, SessionEventFrame, SessionObserveEventRequest,
  SessionProjectionFrame, SessionStateRequest, SessionState, SessionWaitRequest, SessionWaitValue,
  SessionPromptRequest,
  SessionPromptReconcileRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
} from './types.ts'

export type * from './types.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/** Session Controller deployment policy. */
export interface Config {
  /** Moved to the `workspace-files` plugin; a value here fails configuration loading. */
  readonly nativeOpen?: never
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
  /** Trusted host configuration, never a remote request field. */
  readonly reserveInitialSystemHeadPresets?: string[]
  /** Whether browser conversation history requests Agent activation. */
  readonly clientFollowActivation?: boolean
}

/** Deployment policy after schema defaults have been applied. */
type ResolvedConfig = Omit<Config, 'clientFollowActivation'> & {
  /** Validated list work budget in milliseconds, including the schema default. */
  readonly listWorkSliceMs: number
  /** Validated trusted initial system head preset IDs. */
  readonly reserveInitialSystemHeadPresets: string[]
  /** Runtime-managed browser follow activation preference. */
  readonly clientFollowActivation: Volatile<boolean>
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'llm',
    'remoteAccess',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'typertGateway',
    'workspaceRegistry',
  ]

  static Config: z<Config, ResolvedConfig> = z.object({
    nativeOpen: z.never().description('Moved to the workspace-files plugin configuration.'),
    listWorkSliceMs: z.natural().min(1).default(16),
    reserveInitialSystemHeadPresets: z.array(z.string().min(1)).default([]),
    clientFollowActivation: z.boolean().description('Whether browser conversation history requests Agent activation.').default(true).volatile(),
  })

  private historyController!: HistoryController
  private stateController!: StateController
  private webController!: WebController

  private agents!: ApiSessionAgentController
  private commands!: SessionCommandController
  private controlState!: SessionControlController
  private listState!: ApiSessionList
  private readonly listWorkSliceMs: number
  private readonly protectedHeadPresetIds: ReadonlySet<string>
  private readonly promotions = new Set<Promise<void>>()

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - validated deployment policy supplied by the plugin runtime.
   */
  constructor(ctx: Context, config: ResolvedConfig) {
    super(ctx, 'sessionController', { namespace: 'session' })
    this.listWorkSliceMs = config.listWorkSliceMs
    this.protectedHeadPresetIds = new Set(config.reserveInitialSystemHeadPresets)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.typert.resources.register('session', { resolve: resolveSessionResource })
    this.agents = new ApiSessionAgentController(ctx, this.protectedHeadPresetIds)
    this.agents.initialize()
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd())
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    this.controlState = new SessionControlController(ctx)
    // Registered before history so reverse-order teardown closes every
    // follower before waiting for already-admitted promotions.
    ctx.effect(() => async () => {
      await Promise.allSettled([...this.promotions])
    }, 'session-controller.promotions')
    // Assistant-stream observation must be live before the list read yields: an Agent's
    // opening frame arriving during that await would otherwise have no listener.
    this.historyController = new HistoryController(ctx)
    this.stateController = new StateController(ctx, this.historyController)
    this.webController = new WebController(ctx, this.historyController, (observation, admitResume) => {
      this.promote(observation, admitResume)
    })
    this.listState = new ApiSessionList(ctx, this.listWorkSliceMs)
    await this.commands.initialize()
    ctx.fiber.assertActive()
    await this.listState.initialize()
    ctx.fiber.assertActive()
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      ctx.emit('api-session/removed', session.id)
    })
    const publishAgentAvailability = ({ agent }: { agent: Agent }): undefined => {
      if (ctx.sessions.get(agent.id) === agent.session) {
        ctx.emit('api-session/added', this.listState.summaryFor(agent.session))
      }
    }
    ctx.on('agent/created', publishAgentAvailability)
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
      ctx.emit('api-session/activity', session.id, event.time)
    })
  }

  /**
   * Request background activation through the existing Session Agent controller.
   * @param observation - owned lease disposed by the background task; callers retain their own lease separately.
   */
  private promote(observation: SessionObservation, admitResume?: (session: Session) => boolean): void {
    const sessionId = observation.header.id
    const task = (async () => {
      using ownedObservation = observation
      const result = await this.agents.resolveObservedAgent(ownedObservation, admitResume)
      if ('error' in result) this.ctx.emit('api-session/error', sessionId,
        admitResume === undefined ? result.error.message : 'Session activation is unavailable')
    })().catch((error: unknown) => {
      this.ctx.logger.error(`session-controller: background activation for "${sessionId}" failed: ${errorChain(error)}`)
    })
    this.promotions.add(task)
    void task.finally(() => { this.promotions.delete(task) })
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Read all visible Session rows without resuming an Agent.
   * @param _request - reserved empty list request.
   * @param signal - cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('list')
  async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    const items = await this.listState.list(signal)
    if (principalOf(this.ctx.invocation) === undefined) return { items }
    const visible: typeof items = []
    for (const item of items) {
      if (await this.ctx.remoteAccess.admitItem({ kind: 'session', id: item.sessionId }, { _request }, signal)) visible.push(item)
    }
    return { items: visible }
  }

  /**
   * Search visible Session content without resuming an Agent. A non-owner
   * searches only the admitted Session corpus; result bounds and `hasMore`
   * describe the admitted results.
   * @param request - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    const permits = principalOf(this.ctx.invocation) === undefined ? undefined
      : (id: SessionId) => this.ctx.remoteAccess.admitItem({ kind: 'session', id }, { request }, signal)
    return this.listState.search(request.query, signal, permits)
  }

  /**
   * Create one ordinary Session for a new conversation, reusing the named blank Session while it is reusable.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @returns the created or reused Session identity and its preset when configured.
   */
  @Remote('create')
  async create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    const invocation = this.ctx.invocation
    const principal = principalOf(invocation)
    if (principal === undefined || invocation === undefined) return this.commands.create(request)
    const refuse = (): never => {
      throw new RemoteError('remote-access/denied', 'Session creation is unavailable', { action: 'session/create', reason: 'no-allow' })
    }
    const admit = (resource: RemoteAccessResource): void => {
      invocation.signal.throwIfAborted()
      if (this.ctx.remoteAccess.decide({
        principal, action: 'session/create', resources: [resource], args: invocation.request.args,
      }).kind !== 'allow') refuse()
    }
    // Pin the default before resolution or any asynchronous command effect.
    const preset = request.agentPreset ?? this.ctx.get('agentPresets')?.defaultId
    if (preset === undefined) return refuse()
    admit(request.sessionId === undefined ? { kind: 'global' } : { kind: 'session', id: request.sessionId })
    admit({ kind: 'agentPreset', id: preset })
    const mayRecompose = (sessionId: SessionId, agentPreset: string): boolean => this.ctx.remoteAccess.decide({
      principal, action: 'agentPresets/select',
      resources: [{ kind: 'session', id: sessionId }, { kind: 'agentPreset', id: agentPreset }],
      args: { agentId: sessionId, agentPreset },
    }).kind === 'allow'
    const globalObserved = this.ctx.remoteAccess.bindObservedAdmission({ kind: 'global' }, { request }, invocation.signal)
    const namedObserved = request.sessionId === undefined ? undefined : this.ctx.remoteAccess.bindObservedAdmission(
      { kind: 'session', id: request.sessionId }, { request }, invocation.signal,
    )
    const observe = globalObserved === undefined && namedObserved === undefined ? undefined
      : (resource: RemoteAccessResource, effect: unknown): void => {
        const qualify = resource.kind === 'global' ? globalObserved
          : resource.kind === 'session' && resource.id === request.sessionId ? namedObserved : undefined
        if (qualify?.(effect) !== true) refuse()
      }
    try {
      return await this.commands.create({ ...request, agentPreset: preset }, {
        admit, mayRecompose, ...(observe === undefined ? {} : { observe }),
      })
    } catch (error) {
      const code = remoteErrorOf(error)?.code
      if (code === 'agent-preset/not-found' || code === 'agent-preset/invalid') return refuse()
      throw error
    }
  }

  /**
   * Select one Session-local model after explicitly resuming the Session; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    const invocation = this.ctx.invocation
    const admit = this.bindCommandAdmission(request)
    const admitDefault = invocation === undefined ? undefined : this.ctx.remoteAccess.bindObservedAdmission(
      { kind: 'global' }, { request }, invocation.signal,
    )
    return this.commands.selectModel(request, (session, selected) => admit === undefined
      ? this.ctx.remoteAccess.allows({ kind: 'global' })
      : admitDefault?.({ kind: 'session-model-default', session, selected }) === true, admit)
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.commands.rename(request, this.bindCommandAdmission(request))
  }

  /**
   * Fork one cold-readable exact event prefix into a new Session. An omitted
   * boundary selects the latest completed-turn prefix; an open cut receives
   * synthetic fork closers.
   * @param request - source Session, optional exact inclusive event boundary, migration preflight choice, and child origin.
   * @returns the new Session identity.
   */
  @Remote('fork')
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    const invocation = this.ctx.invocation
    const principal = principalOf(invocation)
    const refuse = (): never => {
      throw new RemoteError('remote-access/denied', 'Fork is unavailable', { action: 'session/fork', reason: 'no-allow' })
    }
    const admit = principal === undefined || invocation === undefined ? undefined : (resources: readonly RemoteAccessResource[]): void => {
      invocation.signal.throwIfAborted()
      if (this.ctx.remoteAccess.decide({
        principal, action: 'session/fork', resources, args: invocation.request.args,
      }).kind !== 'allow') refuse()
    }
    try {
      return await this.commands.fork(request, admit, invocation?.signal)
    } catch (error) {
      const code = remoteErrorOf(error)?.code
      if (admit !== undefined && (code === 'agent-preset/not-found' || code === 'agent-preset/invalid' || code === 'session/migration-required')) return refuse()
      throw error
    }
  }

  /**
   * Admit one prompt after explicitly resuming its Session.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  @Remote('prompt')
  async prompt(request: SessionPromptRequest | SessionPromptReconcileRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    if (request.mode !== 'reconcile' && request.content.length > 0 && !hasPromptContent(request.content)) {
      throw new RemoteError('gateway/bad-request', 'prompt content must include non-whitespace text or an attachment', {})
    }
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    // The caller is recorded only when it is not the owner, so owner messages keep their exact source.
    const principal = principalOf(this.ctx.invocation)
    const source: MessageSource = {
      kind: request.mode !== 'reconcile' && request.content.length === 0 ? 'retry' : 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      ...(principal === undefined ? {} : { principal }),
    }
    if (request.mode === 'reconcile') {
      if (!/^v1:[a-f0-9]{64}$/.test(request.requestProof)) {
        throw new RemoteError('gateway/bad-request', 'invalid original request proof', {})
      }
      return this.commands.reconcilePrompt(request, source, this.bindCommandAdmission(request, signal), signal)
    }
    return this.commands.prompt(request, source, this.bindCommandAdmission(request, signal), signal)
  }

  /**
   * Read one image after gateway authorization and, for a non-owner, exact Session occurrence admission.
   * @param request - image reference and Session resource scope.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  async attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    const invocation = this.ctx.invocation
    const principal = principalOf(invocation)
    if (principal === undefined || invocation === undefined) return this.commands.attachment(request)
    const qualify = this.bindReadAdmission(request.sessionId, { request }, invocation.signal, 'session/attachment', 'session-image-read')
    const refuse = (): never => {
      throw new RemoteError('remote-access/denied', 'Image is unavailable', { action: 'session/attachment', reason: 'no-allow' })
    }
    const admit = (): void => {
      invocation.signal.throwIfAborted()
      if (this.ctx.remoteAccess.decide({
        principal, action: 'session/attachment', resources: [{ kind: 'session', id: request.sessionId }],
        args: invocation.request.args,
      }).kind !== 'allow') refuse()
    }
    admit()
    using observed = await (async () => {
      try {
        if (this.ctx.sessions.get(request.sessionId) === undefined) {
          const stored = await this.ctx.get('sessionPersistence')?.stat(request.sessionId)
          if (stored?.formatStatus === 'migration-required' && this.ctx.sessions.get(request.sessionId) === undefined) return undefined
        }
        admit()
        return await this.ctx.sessionQuery.observeSession(request.sessionId, {
          signal: invocation.signal, projectionMode: qualify === undefined ? 'none' : 'all',
        })
      } catch {
        return undefined
      }
    })()
    admit()
    if (observed === undefined || observed.header.id !== request.sessionId) return refuse()
    let visible: boolean
    try { visible = hasSessionImage(observed.events, request.attachment) }
    catch { return refuse() }
    if (!visible) return refuse()
    qualify?.(observed)
    const value = await this.commands.attachment(request)
    admit()
    qualify?.(observed)
    return value
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.updateQueue(request, this.bindCommandAdmission(request))
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): Promise<SessionCancelValue> {
    return this.commands.cancel(request, this.bindCommandAdmission(request), this.ctx.invocation?.signal)
  }

  private bindCommandAdmission(
    request: { readonly sessionId: SessionId }, signal?: AbortSignal,
  ): ((effect: unknown) => boolean) | undefined {
    const invocation = this.ctx.invocation
    if (invocation === undefined) return undefined
    return this.ctx.remoteAccess.bindObservedAdmission({ kind: 'session', id: request.sessionId }, { request }, signal ?? invocation.signal)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @deprecated Use `events`; this entry point remains for existing Web callers.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor; an omitted `throughSeq` selects the observed log end.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    const id = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId
    return this.historyController.events(request, signal, this.bindReadAdmission(id, { request }, signal, 'session/page', 'session-history-page'))
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor.
   */
  @Remote
  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    const id = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId
    return this.historyController.events(request, signal, this.bindReadAdmission(id, { request }, signal, 'session/events', 'session-history-page'))
  }

  /**
   * Subscribe to Session events without reading a snapshot.
   * @param request - Session address.
   * @param signal - subscription cancellation.
   * @returns readiness and subsequent events, without a snapshot.
   */
  @Remote({ mode: 'stream' })
  observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    const id = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId
    return this.historyController.observeEvent(request, signal,
      this.bindReadAdmission(id, { request }, signal, 'session/observeEvent', 'session-event-opening'))
  }

  /**
   * Subscribe to Session projection changes.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns readiness followed by one projection change frame per committed event.
   */
  @Remote({ mode: 'stream' })
  observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    return this.historyController.observeProjections(request, signal,
      this.bindReadAdmission(request.sessionId, { request }, signal, 'session/observeProjections', 'session-projection-opening'))
  }

  /**
   * Read passive Session state.
   * @param request - target Session.
   * @param signal - read cancellation.
   * @returns current passive state.
   */
  @Remote
  state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState> {
    return this.stateController.state(request, signal,
      this.bindReadAdmission(request.sessionId, { request }, signal, 'session/state', 'session-state-read'))
  }

  /**
   * Subscribe to complete Session state replacements.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns complete passive state replacements.
   */
  @Remote({ mode: 'stream' })
  observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState> {
    return this.stateController.observeState(request, signal,
      this.bindReadAdmission(request.sessionId, { request }, signal, 'session/observeState', 'session-state-read'))
  }

  /**
   * Wait for Session quiescence or pending input with bounded assistant output.
   * @param request - Session, wait bounds and output window.
   * @param signal - caller cancellation.
   * @returns stopping state and bounded assistant output.
   */
  @Remote
  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue> {
    return this.stateController.wait(request, signal,
      this.bindReadAdmission(request.sessionId, { request }, signal, 'session/wait', 'session-state-read'),
      this.bindReadAdmission(request.sessionId, { request }, signal, 'session/wait', 'session-wait-output'))
  }

  /**
   * Follow one Session log from its opening or resume cursor.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    const id = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId
    const admit = this.ctx.remoteAccess.bindObservedAdmission({ kind: 'session', id }, { request }, signal)
    return this.webController.follow(request, signal, admit)
  }

  /**
   * Read exact projections, returning cached hints only when migration is required.
   * @param request - Session whose current values are required.
   * @param signal - cancellation for the Session read.
   * @returns a sequenced baseline, cached hints when migration is deferred, or null when absent.
   */
  @Remote('projections')
  projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    return this.historyController.projections(request, signal,
      this.bindReadAdmission(request.sessionId, { request }, signal, 'session/projections', 'session-projection-read'))
  }

  private bindReadAdmission(
    id: SessionId, args: Readonly<Record<string, unknown>>, signal: AbortSignal,
    action: 'session/page' | 'session/events' | 'session/projections' | 'session/state' | 'session/observeEvent' | 'session/observeProjections' | 'session/observeState' | 'session/wait' | 'session/attachment',
    kind: 'session-history-page' | 'session-projection-read' | 'session-state-read' | 'session-event-opening' | 'session-projection-opening' | 'session-wait-output' | 'session-image-read',
  ): ((observation: SessionObservation | undefined) => void) | undefined {
    const admit = this.ctx.remoteAccess.bindObservedAdmission({ kind: 'session', id }, args, signal)
    if (admit === undefined) return undefined
    return (observation) => {
      if (observation === undefined || observation.header.id !== id || !admit({ kind, observation })) {
        throw new RemoteError('remote-access/denied', 'Session read is unavailable', { action, reason: 'no-allow' })
      }
    }
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    for await (const frame of this.controlState.control(signal)) {
      switch (frame.type) {
        case 'baseline': {
          const visible: [string, (typeof frame.value.projections)[SessionId]][] = []
          for (const [sessionId, projection] of Object.entries(frame.value.projections)) {
            if (await this.ctx.remoteAccess.admitItem({ kind: 'session', id: sessionId as SessionId }, {}, signal)) visible.push([sessionId, projection])
          }
          const projections = Object.fromEntries(visible)
          yield { type: 'baseline', value: { ...frame.value, projections } }
          break
        }
        case 'projection':
          if (await this.ctx.remoteAccess.admitItem({ kind: 'session', id: frame.sessionId }, {}, signal)) yield frame
          break
        /* v8 ignore next -- closed control-frame union. */
        default:
          assertNever(frame)
      }
    }
  }
}

export default SessionController
