/**
 * Host method-level access control. The Gateway asks `decide()` before it
 * dispatches a non-owner call or forwards an event to a non-owner Peer; list
 * methods filter items through `allows()`; every Peer reads its own access
 * snapshot, first from the index and then from `follow()`. Business packages
 * register one policy per non-owner principal kind.
 * @module @deepseek-ai/dsh-api-remote-access
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  Remote,
  TypertRemoteService,
  principalOf,
  type Principal,
  type PrincipalMap,
  type PeerScope,
  type RemoteAccessResource,
} from '@deepseek-ai/dsh-typert-protocol'
import { REMOTE_ACCESS_SNAPSHOT_KEY } from './snapshot.ts'
import type {
  RemoteAccessAction,
  RemoteAccessDecision,
  RemoteAccessFrame,
  RemoteAccessGrant,
  RemoteAccessPolicy,
  RemoteAccessRequest,
} from './types.ts'

export type * from './types.ts'
export { REMOTE_ACCESS_SNAPSHOT_KEY } from './snapshot.ts'

/** The opening frame of a snapshot generation. */
export type RemoteAccessBaseline = Extract<RemoteAccessFrame, { type: 'baseline' }>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host method-level access control for non-owner Peers. */
    remoteAccess: RemoteAccessService
  }
}

/** The snapshot endpoint every Peer may read for itself. */
const FOLLOW_ACTION: RemoteAccessAction = 'remoteAccess/follow'
const ALLOW: RemoteAccessDecision = Object.freeze({ kind: 'allow' })
const NO_ALLOW: RemoteAccessDecision = Object.freeze({ kind: 'deny', reason: 'no-allow' })
const POLICY_FAILED: RemoteAccessDecision = Object.freeze({ kind: 'deny', reason: 'policy-failed' })
const OWNER: Principal = Object.freeze({ kind: 'owner' })
const OWNER_BASELINE: RemoteAccessBaseline = Object.freeze({ type: 'baseline', owner: true })

/**
 * A binding seen without its resource kind. Method syntax keeps the condition
 * of every kind assignable; each condition is called only with a resource
 * equal to its own binding's resource.
 */
interface ErasedBinding {
  readonly role: { readonly actions: readonly RemoteAccessAction[] }
  readonly resource: RemoteAccessResource
  condition?(request: {
    readonly action: RemoteAccessAction
    readonly resource: RemoteAccessResource
    readonly args?: Readonly<Record<string, unknown>>
  }): RemoteAccessDecision
}

/** One registered policy with the principal kind it serves. */
interface PolicyEntry {
  readonly kind: string
  readonly policy: RemoteAccessPolicy<Principal>
}

/** A condition's refusal. */
type Refusal = Extract<RemoteAccessDecision, { kind: 'deny' }>

/** The answer for one action on one resource, before any `explain()`. */
type Evaluation =
  | { readonly kind: 'allow' }
  /** No binding allows; `refusal` is the first refusing condition's decision, if any condition ran. */
  | { readonly kind: 'refuse'; readonly refusal: Refusal | undefined }
  | { readonly kind: 'failed' }

const ALLOWED: Evaluation = Object.freeze({ kind: 'allow' })
const FAILED: Evaluation = Object.freeze({ kind: 'failed' })

/** One open non-owner snapshot generation; changes coalesce until its reader wakes. */
class AccessFollower {
  private dirty = false
  private wake: (() => void) | undefined

  /** @param principal - the generation's caller identity; never the owner. */
  constructor(readonly principal: Principal) {}

  /** Mark the generation stale and wake its reader. */
  touch(): void {
    this.dirty = true
    this.wake?.()
  }

  /**
   * Wait until the generation is stale or cancelled.
   * @param signal - generation cancellation.
   * @returns true when stale; false once cancelled.
   */
  async changed(signal: AbortSignal): Promise<boolean> {
    const abort = (): void => { this.wake?.() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!this.dirty && !signal.aborted) {
        await new Promise<void>((resolve) => { this.wake = resolve })
        this.wake = undefined
      }
    } finally {
      signal.removeEventListener('abort', abort)
    }
    this.dirty = false
    return !signal.aborted
  }
}

/**
 * Registry of access policies, the Gateway's access decisions, list
 * filtering, and the per-Peer access snapshot. Every composition that mounts
 * the Gateway mounts this service too.
 */
export class RemoteAccessService extends TypertRemoteService {
  private readonly policies = new Map<string, PolicyEntry>()
  /** Policies whose failure was logged since the last `invalidate()`; their later failures stay silent. */
  private readonly reported = new Set<PolicyEntry>()
  private readonly followers = new Set<Pick<AccessFollower, 'principal' | 'touch'>>()
  /** Aborted when this instance unloads; every open snapshot generation ends with it. */
  private readonly lifetime = new AbortController()

  /** @param ctx - owning Host plugin Context. */
  constructor(ctx: Context) {
    super(ctx, 'remoteAccess')
    ctx.effect(() => () => {
      this.lifetime.abort()
      this.followers.clear()
    }, 'remoteAccess: snapshot generations')
    // Every index opens with the access snapshot of the Peer it speaks for.
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.on('webserver/index-inject', (table, peer) => {
        table.push({ kind: 'global', name: REMOTE_ACCESS_SNAPSHOT_KEY, value: this.snapshotFor(peer.principal) })
      })
    })
  }

  /**
   * Register the policy of one non-owner principal kind in the caller's
   * fiber; open snapshots are recomputed on registration and removal.
   * @param kind - the principal kind the policy serves; never `owner`.
   * @param policy - business-owned bindings and refusal reasons for principals of `kind`.
   * @returns disposer removing this policy.
   * @throws Error when `kind` already has a policy.
   */
  registerPolicy<K extends Exclude<keyof PrincipalMap, 'owner'>>(kind: K, policy: RemoteAccessPolicy<PrincipalMap[K]>): () => void {
    const policies = this.policies
    if (policies.has(kind)) throw new Error(`remote access: principal kind ${JSON.stringify(kind)} already has a policy`)
    const entry: PolicyEntry = { kind, policy }
    const dispose = this.ctx.effect(() => {
      policies.set(kind, entry)
      this.invalidate()
      return () => {
        policies.delete(kind)
        this.invalidate()
      }
    }, `remoteAccess.registerPolicy(${JSON.stringify(kind)})`)
    return () => { void dispose() }
  }

  /**
   * Report that the bindings or condition answers for `principal` may have
   * changed. Business packages call this on every grant, revocation, mode
   * change, and expiry; open snapshots re-push, and the next failure of each
   * policy is logged again.
   * @param principal - affected principal; omitted for every principal.
   */
  invalidate(principal?: Principal): void {
    this.reported.clear()
    const key = principal === undefined ? undefined : canonicalJson(principal)
    for (const follower of this.followers) {
      if (key === undefined || canonicalJson(follower.principal) === key) follower.touch()
    }
  }

  /**
   * Observe invalidations for the current Remote caller's filtered projection.
   * This is a Host-only wake-up, not a grant or a snapshot of bindings.
   * Owners and calls outside a Remote invocation need no invalidation.
   * @param notify - synchronous wake-up of the projection reader.
   * @returns disposer for this observation generation.
   */
  observeInvalidation(notify: () => void): () => void {
    const principal = principalOf(this.ctx.invocation)
    if (principal === undefined || this.lifetime.signal.aborted) return () => {}
    const follower = {
      principal,
      touch: () => {
        try { notify() }
        catch (error) { this.ctx.logger.warn('remote access: projection wake-up failed', error) }
      },
    }
    this.followers.add(follower)
    return () => { this.followers.delete(follower) }
  }

  /**
   * Decide one validated Gateway request, or a concrete effect its trusted Host owner resolved.
   * The owner is allowed, and so is `remoteAccess/follow`: every Peer reads
   * its own snapshot. Otherwise the action is allowed only when, on every
   * listed resource, some binding of the principal's policy names that
   * resource, has a role listing the action, and has no condition or a
   * condition that allows. `bindings()` is called once per decision.
   * @param request - the caller or recipient, the action, the resources it
   *   touches, and a call's arguments.
   * @returns `allow`; or `deny` with `no-allow` when the principal kind has
   *   no policy, the first refusing condition's reason on the first resource
   *   no binding allows, else `explain()`'s reason, else `no-allow`;
   *   `policy-failed` when `bindings()`, a condition, or `explain()` throws,
   *   or a condition returns an invalid synchronous decision,
   *   logged once per policy until the next `invalidate()`. The Gateway
   *   throws `remote-access/denied` for a denied call and drops a denied event.
   */
  decide(request: RemoteAccessRequest<Principal>): RemoteAccessDecision {
    const { principal, action } = request
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
    if (principal.kind === 'owner' || action === FOLLOW_ACTION) return ALLOW
    const entry = this.policies.get(principal.kind)
    if (entry === undefined) return NO_ALLOW
    const bindings = this.bindingsOf(entry, principal, action)
    if (bindings === undefined) return POLICY_FAILED
    for (const resource of request.resources) {
      const evaluation = this.evaluate(entry, bindings, action, resource, request.args)
      switch (evaluation.kind) {
        case 'allow':
          continue
        case 'failed':
          return POLICY_FAILED
        case 'refuse':
          return evaluation.refusal ?? this.explain(entry, request)
        /* v8 ignore next -- closed union. */
        default:
          return assertNever(evaluation)
      }
    }
    return ALLOW
  }

  /**
   * Qualify a concrete call before lookup. Neither qualification nor an
   * asynchronous wait can transfer or add the underlying grant.
   * @param request - validated original call and resolved resources.
   * @param signal - invocation cancellation.
   * @returns current admission decision.
   */
  async admitCall(request: RemoteAccessRequest<Principal>, signal: AbortSignal): Promise<RemoteAccessDecision> {
    signal.throwIfAborted()
    const entry = this.policies.get(request.principal.kind)
    const decision = this.decide(request)
    signal.throwIfAborted()
    if (decision.kind !== 'allow') return decision
    if (request.principal.kind === 'owner' || request.action === FOLLOW_ACTION) return decision
    if (entry === undefined || this.lifetime.signal.aborted || this.policies.get(request.principal.kind) !== entry) return NO_ALLOW
    if (entry.policy.qualifyCall === undefined) return decision
    try {
      const qualified = await entry.policy.qualifyCall(request, signal)
      signal.throwIfAborted()
      if (typeof qualified !== 'object' || qualified === null
        || (qualified.kind !== 'allow' && (qualified.kind !== 'deny' || typeof qualified.reason !== 'string'))) {
        throw new TypeError('remote access: invalid call qualification')
      }
      if (qualified.kind === 'deny') return qualified
      if (this.lifetime.signal.aborted || this.policies.get(request.principal.kind) !== entry) return NO_ALLOW
      const current = this.decide(request)
      signal.throwIfAborted()
      return this.lifetime.signal.aborted || this.policies.get(request.principal.kind) !== entry ? NO_ALLOW : current
    } catch (error) {
      signal.throwIfAborted()
      this.report(entry, `qualify call for ${request.action}`, error)
      return POLICY_FAILED
    }
  }

  /**
   * Bind an optional effect qualification to the invocation and exact resource.
   * The native owner must present its actual cut, not the earlier preflight.
   * @param resource - concrete resource whose effect is being performed.
   * @param args - validated request arguments from the owning method.
   * @param signal - invocation cancellation.
   * @returns a synchronous check, or undefined for ordinary unqualified callers.
   */
  bindObservedAdmission(
    resource: RemoteAccessResource, args: Readonly<Record<string, unknown>>, signal: AbortSignal,
  ): ((effect: unknown) => boolean) | undefined {
    const invocation = this.ctx.invocation
    const principal = principalOf(invocation)
    if (invocation === undefined || principal === undefined) return undefined
    const entry = this.policies.get(principal.kind)
    if (entry === undefined) return () => false
    if (entry.policy.qualifyCall === undefined && entry.policy.qualifyObserved === undefined) return undefined
    const action: RemoteAccessAction = `${invocation.request.namespace}/${invocation.request.method}`
    const request = { principal, action, resources: [resource], args }
    const current = (): boolean => !signal.aborted && !invocation.signal.aborted && !invocation.peer.signal.aborted
      && !this.lifetime.signal.aborted
      && this.policies.get(principal.kind) === entry
    return this.observedCheck(entry, request, current)
  }

  /**
   * Admit a validated concrete call owned outside Gateway. The trusted Host
   * supplies the authenticated Peer, not a principal decoded from the body.
   * Both qualifications must exist; the returned check is bound to the
   * current policy generation and must approve each actual effect.
   * @param peer - authenticated non-owner Peer.
   * @param call - owner-validated action, exact resources and arguments.
   * @param signal - request cancellation.
   * @returns the effect check, or undefined on refusal.
   */
  async admitObservedCall(
    peer: PeerScope, call: Omit<RemoteAccessRequest<Principal>, 'principal'>, signal: AbortSignal,
  ): Promise<((effect: unknown) => boolean) | undefined> {
    const principal = peer.principal
    const entry = this.policies.get(principal.kind)
    if (principal.kind === 'owner' || call.action === FOLLOW_ACTION || call.resources.length === 0
      || entry?.policy.qualifyCall === undefined || entry.policy.qualifyObserved === undefined) return undefined
    const request = { ...call, principal }
    const current = (): boolean => !signal.aborted && !peer.signal.aborted && !this.lifetime.signal.aborted
      && this.policies.get(principal.kind) === entry
    if (!current()) return undefined
    const decision = await this.admitCall(request, AbortSignal.any([signal, peer.signal]))
    if (decision.kind !== 'allow' || !current()) return undefined
    return this.observedCheck(entry, request, current)
  }

  private observedCheck(
    entry: PolicyEntry, request: RemoteAccessRequest<Principal>, current: () => boolean,
  ): (effect: unknown) => boolean {
    return (effect) => {
      try {
        if (!current() || this.decide(request).kind !== 'allow' || !current()) return false
        if (entry.policy.qualifyObserved === undefined) return false
        const qualified = entry.policy.qualifyObserved(request, effect)
        if (typeof qualified !== 'object' || qualified === null
          || (qualified.kind !== 'allow' && (qualified.kind !== 'deny' || typeof qualified.reason !== 'string'))) {
          throw new TypeError('remote access: invalid effect qualification')
        }
        return qualified.kind === 'allow' && current() && this.decide(request).kind === 'allow' && current()
      } catch (error) {
        this.report(entry, `qualify effect for ${request.action}`, error)
        return false
      }
    }
  }

  /**
   * Qualify one concrete item of a global collection; a global grant alone
   * never implies disclosure of the item's resource.
   * @param resource - identity of the item.
   * @param args - validated collection request.
   * @param signal - collection cancellation.
   * @returns whether this item may be disclosed now.
   */
  async admitItem(resource: RemoteAccessResource, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    const invocation = this.ctx.invocation
    const principal = principalOf(invocation)
    if (invocation === undefined || principal === undefined) return true
    if (invocation.peer.signal.aborted) return false
    const entry = this.policies.get(principal.kind)
    if (entry === undefined) return false
    if (entry.policy.qualifyCall === undefined) return this.allows(resource)
    const action: RemoteAccessAction = `${invocation.request.namespace}/${invocation.request.method}`
    const decision = await this.admitCall({ principal, action, resources: [{ kind: 'global' }, resource], args }, signal)
    return decision.kind === 'allow' && !invocation.peer.signal.aborted && !signal.aborted
      && this.policies.get(principal.kind) === entry
  }

  /**
   * Filter items inside a Remote method. The invocation is read from the
   * Context that accessed this service, so call it as
   * `this.ctx.remoteAccess.allows(resource)` from the Remote method. Each
   * check reads the policy's bindings again, so a long-running stream sees
   * binding changes from the next check on.
   * @param resource - resource of one result item.
   * @returns true for the owner and outside a Remote call; otherwise whether
   *   the invocation's endpoint action is allowed on `resource` without call
   *   arguments, false when the policy is absent or fails.
   */
  allows(resource: RemoteAccessResource): boolean {
    const invocation = this.ctx.invocation
    const principal = principalOf(invocation)
    if (invocation === undefined || principal === undefined) return true
    const action: RemoteAccessAction = `${invocation.request.namespace}/${invocation.request.method}`
    const entry = this.policies.get(principal.kind)
    if (entry === undefined) return false
    const bindings = this.bindingsOf(entry, principal, action)
    return bindings !== undefined && this.evaluate(entry, bindings, action, resource, undefined).kind === 'allow'
  }

  /**
   * The baseline a page opens with before its snapshot stream connects; every
   * index the webServer renders carries it under
   * {@link REMOTE_ACCESS_SNAPSHOT_KEY} for the Peer the page speaks for.
   * @param principal - the page's caller identity.
   * @returns the owner baseline for the owner; otherwise the principal's current grants.
   */
  snapshotFor(principal: Principal): RemoteAccessBaseline {
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
    if (principal.kind === 'owner') return OWNER_BASELINE
    return { type: 'baseline', owner: false, grants: this.grantsFor(principal) }
  }

  /**
   * Stream the calling Peer's access snapshot: one baseline, then `upsert`
   * and `remove` frames after each `invalidate()` and each policy
   * registration or removal that changes a grant. The owner receives only
   * `{ owner: true }`. The generation ends when `signal` aborts or this
   * service unloads, so a reloaded service starts every reader from a fresh
   * baseline.
   * @param signal - generation cancellation.
   * @returns the access frames of one generation.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<RemoteAccessFrame> {
    signal.throwIfAborted()
    const generation = AbortSignal.any([signal, this.lifetime.signal])
    const principal = principalOf(this.ctx.invocation)
    if (principal === undefined) {
      yield this.snapshotFor(OWNER)
      await abortion(generation)
      return
    }
    const follower = new AccessFollower(principal)
    this.followers.add(follower)
    try {
      let sent = this.grantsFor(principal)
      yield { type: 'baseline', owner: false, grants: sent }
      while (await follower.changed(generation)) {
        const next = this.grantsFor(principal)
        const previous = sent
        sent = next
        for (const grant of next) {
          const before = previous.find(other => sameResource(other.resource, grant.resource))
          if (before === undefined || !sameActions(before.actions, grant.actions)) yield { type: 'upsert', grant }
        }
        for (const grant of previous) {
          if (!next.some(other => sameResource(other.resource, grant.resource))) yield { type: 'remove', resource: grant.resource }
        }
      }
    } finally {
      this.followers.delete(follower)
    }
  }

  /** One `bindings()` call; `undefined` after a logged failure. */
  private bindingsOf(entry: PolicyEntry, principal: Principal, purpose: string): readonly ErasedBinding[] | undefined {
    try {
      return entry.policy.bindings(principal)
    } catch (error) {
      // A policy failure is contained to this question, so one faulty rule cannot break a shared event stream.
      this.report(entry, `list bindings for ${purpose}`, error)
      return undefined
    }
  }

  /** Find a binding on `resource` whose role lists `action` and whose condition, if any, allows. */
  private evaluate(
    entry: PolicyEntry,
    bindings: readonly ErasedBinding[],
    action: RemoteAccessAction,
    resource: RemoteAccessResource,
    args: Readonly<Record<string, unknown>> | undefined,
  ): Evaluation {
    let refusal: Refusal | undefined
    for (const binding of bindings) {
      if (!sameResource(binding.resource, resource) || !binding.role.actions.includes(action)) continue
      if (binding.condition === undefined) return ALLOWED
      try {
        const decision: unknown = binding.condition(args === undefined ? { action, resource } : { action, resource, args })
        if (decision instanceof Promise) {
          // The invalid callback is reported synchronously; contain its later rejection.
          void decision.catch(() => {})
          throw new TypeError('remote access: invalid synchronous condition')
        }
        if (typeof decision !== 'object' || decision === null || !('kind' in decision)
          || ('then' in decision && typeof decision.then === 'function')) {
          throw new TypeError('remote access: invalid synchronous condition')
        }
        if (decision.kind === 'allow') return ALLOWED
        if (decision.kind !== 'deny' || !('reason' in decision) || typeof decision.reason !== 'string') {
          throw new TypeError('remote access: invalid synchronous condition')
        }
        refusal ??= { kind: 'deny', reason: decision.reason }
      } catch (error) {
        this.report(entry, `evaluate a condition for ${action}`, error)
        return FAILED
      }
    }
    return { kind: 'refuse', refusal }
  }

  /** The refusal reason `explain()` names, else `no-allow`; `policy-failed` when it throws. */
  private explain(entry: PolicyEntry, request: RemoteAccessRequest<Principal>): RemoteAccessDecision {
    let reason: string | undefined
    try {
      reason = entry.policy.explain?.(request)
    } catch (error) {
      this.report(entry, `explain a refusal of ${request.action}`, error)
      return POLICY_FAILED
    }
    return reason === undefined ? NO_ALLOW : { kind: 'deny', reason }
  }

  /**
   * One grant per bound resource, in first-binding order: the endpoint
   * actions of the resource's bindings that `decide()` would allow there
   * without call arguments. A resource with no such action gets no grant;
   * event actions stay out of the snapshot.
   */
  private grantsFor(principal: Principal): readonly RemoteAccessGrant[] {
    const entry = this.policies.get(principal.kind)
    if (entry === undefined) return []
    const bindings = this.bindingsOf(entry, principal, 'a snapshot')
    if (bindings === undefined) return []
    const grants: RemoteAccessGrant[] = []
    const seen: RemoteAccessResource[] = []
    for (const { resource } of bindings) {
      if (seen.some(other => sameResource(other, resource))) continue
      seen.push(resource)
      const candidates = new Set<RemoteAccessAction>()
      for (const binding of bindings) {
        if (!sameResource(binding.resource, resource)) continue
        for (const action of binding.role.actions) {
          if (!action.startsWith('event:')) candidates.add(action)
        }
      }
      const actions = [...candidates].filter(action => this.evaluate(entry, bindings, action, resource, undefined).kind === 'allow').sort()
      if (actions.length > 0) grants.push(Object.freeze({ resource, actions: Object.freeze(actions) }))
    }
    return grants
  }

  /** Log a policy failure once per policy until the next `invalidate()`; snapshots and lists ask many times per change. */
  private report(entry: PolicyEntry, action: string, error: unknown): void {
    if (this.reported.has(entry)) return
    this.reported.add(entry)
    this.ctx.logger.warn(
      `remote access: the ${JSON.stringify(entry.kind)} policy failed to ${action}; its further failures are not logged until access state changes`)
    this.ctx.logger.warn(error)
  }
}

/* v8 ignore next 3 -- closed-union backstop. */
function assertNever(value: never): never {
  throw new Error(`remote access: unreachable value ${JSON.stringify(value)}`)
}

/** Key-order-independent JSON text identifying one principal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    // Own keys are unique, so no two entries compare equal.
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Resources are equal when their kinds and ids are; `global` carries no id. */
function sameResource(
  left: { readonly kind: string; readonly id?: unknown },
  right: { readonly kind: string; readonly id?: unknown },
): boolean {
  return left.kind === right.kind && left.id === right.id
}

function sameActions(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((action, index) => action === right[index])
}

function abortion(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => { resolve() }, { once: true })
  })
}

export default RemoteAccessService
