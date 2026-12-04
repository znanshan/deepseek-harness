/** Single registered local browser subject. Connection owns the record format,
 * challenge and verification lifecycle; Credentials owns durable transaction
 * and storage. Enrollment methods are trusted in-process operations, not HTTP
 * endpoints. This candidate still requires a separately authorized deployment
 * ceremony and exclusive Home. */
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, type CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import {
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server'

const RECORD = credentialKey('client-connection', 'verified-browser')
const RP_ID = 'localhost'
const CHALLENGE_MS = 60000

/** Trusted composition input. A browser request cannot choose its principal. */
export interface VerifiedBrowserOptions {
  readonly principal: Principal
}

interface Enrollment {
  readonly version: 1
  readonly principal: Principal
  readonly id: string
  readonly publicKey: string
  readonly counter: number
}

type Pending = {
  readonly challenge: string
  readonly origin: string
  readonly expires: number
} & ({ readonly kind: 'enrollment' } | { readonly kind: 'authentication'; readonly credentialId: string })

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalBase64Url(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && /^[A-Za-z0-9_-]+$/u.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value
}

function enrollment(value: CredentialRecord | undefined, principal: Principal): Enrollment | undefined {
  if (value?.kind !== 'grant' || !record(value.payload)) return undefined
  const p = value.payload
  if (p.version !== 1 || !isDeepStrictEqual(p.principal, principal)
    || !canonicalBase64Url(p.id) || !canonicalBase64Url(p.publicKey)
    || typeof p.counter !== 'number' || !Number.isSafeInteger(p.counter)
    || p.counter < 0 || p.counter > 0xffffffff) return undefined
  return { version: 1, principal, id: p.id, publicKey: p.publicKey, counter: p.counter }
}

function commonProof(proof: unknown) {
  if (!record(proof) || proof.type !== 'public-key' || !canonicalBase64Url(proof.id)
    || proof.id !== proof.rawId || !record(proof.response)
    || !canonicalBase64Url(proof.response.clientDataJSON)
    || !record(proof.clientExtensionResults) || Object.keys(proof.clientExtensionResults).length !== 0) return undefined
  try {
    const data: unknown = JSON.parse(Buffer.from(proof.response.clientDataJSON, 'base64url').toString('utf8'))
    if (!record(data) || (data.crossOrigin !== undefined && data.crossOrigin !== false)
      || data.topOrigin !== undefined) return undefined
  } catch { return undefined }
  // This RP requests no client extensions and consumes no attachment or
  // transport hints. Pass only the fields needed by the verifier.
  return { id: proof.id, rawId: proof.id, type: 'public-key' as const,
    clientExtensionResults: {}, response: { clientDataJSON: proof.response.clientDataJSON },
    fields: proof.response }
}

function registrationProof(proof: unknown): RegistrationResponseJSON | undefined {
  const common = commonProof(proof)
  if (common === undefined) return undefined
  const { fields, ...base } = common
  const { attestationObject } = fields
  if (!canonicalBase64Url(attestationObject)) return undefined
  return { ...base, response: { ...base.response, attestationObject } }
}

function authenticationProof(proof: unknown): AuthenticationResponseJSON | undefined {
  const common = commonProof(proof)
  if (common === undefined) return undefined
  const { fields, ...base } = common
  const { authenticatorData, signature, userHandle } = fields
  if (!canonicalBase64Url(authenticatorData) || !canonicalBase64Url(signature)) return undefined
  if (userHandle !== undefined && userHandle !== '' && !canonicalBase64Url(userHandle)) return undefined
  return { ...base, response: { ...base.response, authenticatorData,
    signature, ...(userHandle === undefined ? {} : { userHandle }) } }
}

/** Own the selected subject's pending ceremonies and activation lifetime; Credentials owns durable storage. */
export class VerifiedBrowserCredentials {
  private readonly credentials: CredentialProvider
  private pending: Pending | undefined
  private busy = false
  private sealed = false
  private expectingCommit = false

  constructor(ctx: Context, readonly principal: Principal) {
    this.credentials = ctx.credentials
    // The native local provider emits synchronously after each committed record
    // change. A change not made by this transaction seals this activation;
    // no watcher delay is accepted as authorization for an external writer.
    ctx.on('credentials/record-updated', (key) => {
      if (key !== RECORD) return
      if (this.expectingCommit) this.expectingCommit = false
      else this.seal()
    })
    ctx.effect(() => () => { this.seal() }, 'client-connection: verified browser credentials')
  }

  /** Whether this activation refuses new ceremonies and credential publication. */
  get isSealed(): boolean { return this.sealed }

  /** Irreversibly end new admission in this activation and discard its pending ceremony. */
  seal(): void {
    this.sealed = true
    this.pending = undefined
  }

  /** Seal immediately, then delete the durable registration; deletion failure rejects. */
  async revoke(): Promise<void> {
    this.seal()
    // Failure leaves the current activation sealed; it must not be reported
    // as a durable revocation if the original deletion does not complete.
    await this.credentials.deleteRecord(RECORD)
  }

  private fresh(origin: string): { challenge: string; origin: string; expires: number } {
    return { challenge: randomBytes(32).toString('base64url'), origin, expires: Date.now() + CHALLENGE_MS }
  }

  private canBegin(): boolean {
    return !this.sealed && !this.busy
  }

  /**
   * Begin enrollment only for an unregistered subject in a live, idle activation.
   * @param origin - origin selected by the trusted caller.
   * @returns the pending challenge, or undefined when enrollment is unavailable.
   */
  async beginEnrollment(origin: string): Promise<{ readonly challenge: string } | undefined> {
    if (!this.canBegin()) return undefined
    this.busy = true
    try {
      const current = await this.credentials.readRecord(RECORD)
      if (this.sealed || current !== undefined) return undefined
      const ticket = { kind: 'enrollment' as const, ...this.fresh(origin) }
      this.pending = ticket
      return { challenge: ticket.challenge }
    } finally { this.busy = false }
  }

  /**
   * Begin authentication for the current durable registration.
   * @param origin - origin selected by the trusted caller.
   * @returns the pending challenge and credential id, or undefined when authentication is unavailable.
   */
  async beginAuthentication(origin: string): Promise<{ readonly challenge: string; readonly credentialId: string } | undefined> {
    if (!this.canBegin()) return undefined
    this.busy = true
    try {
      const current = enrollment(await this.credentials.readRecord(RECORD), this.principal)
      if (this.sealed || current === undefined) return undefined
      const ticket = { kind: 'authentication' as const, credentialId: current.id, ...this.fresh(origin) }
      this.pending = ticket
      return { challenge: ticket.challenge, credentialId: ticket.credentialId }
    } finally { this.busy = false }
  }

  private take(kind: Pending['kind'], origin: string): Pending | undefined {
    if (this.sealed || this.busy) return undefined
    const ticket = this.pending
    this.pending = undefined
    if (ticket === undefined || ticket.kind !== kind || ticket.origin !== origin || ticket.expires <= Date.now()) return undefined
    this.busy = true
    return ticket
  }

  private live(ticket: Pending): boolean {
    return !this.sealed && Date.now() < ticket.expires
  }

  private async commit(
    ticket: Pending, mutate: (current: CredentialRecord | undefined) => Promise<Enrollment | undefined>,
  ): Promise<boolean> {
    const mutation = { wrote: false }
    try {
      await this.credentials.modifyRecord(RECORD, async (current) => {
        if (!this.live(ticket)) return undefined
        const next = await mutate(current)
        if (next === undefined || !this.live(ticket)) return undefined
        this.expectingCommit = true
        mutation.wrote = true
        return { kind: 'grant', payload: next }
      })
      // A declined mutation returns the old record. Only our own observed
      // commit, not a nonempty record, can authorize publication.
      if (mutation.wrote && this.expectingCommit) this.seal()
      return mutation.wrote && this.live(ticket) && !this.expectingCommit
    } catch {
      this.seal()
      return false
    } finally {
      this.expectingCommit = false
      this.busy = false
    }
  }

  /**
   * Consume the pending enrollment and persist a verified registration through Credentials.
   * @param origin - origin of the pending ceremony.
   * @param proof - untrusted browser registration response.
   * @returns true only after an observed commit while the ceremony remains live; this is not login.
   */
  async completeEnrollment(origin: string, proof: unknown): Promise<boolean> {
    const ticket = this.take('enrollment', origin)
    if (ticket === undefined) return false
    const response = registrationProof(proof)
    if (response === undefined) { this.busy = false; return false }
    return this.commit(ticket, async (current) => {
      if (current !== undefined) return undefined
      try {
        const result = await verifyRegistrationResponse({
          response, expectedChallenge: ticket.challenge,
          expectedOrigin: origin, expectedRPID: RP_ID, requireUserVerification: true, supportedAlgorithmIDs: [-7],
        })
        if (!result.verified || !result.registrationInfo.userVerified) return undefined
        const c = result.registrationInfo.credential
        if (c.id !== response.id) return undefined
        return { version: 1, principal: this.principal, id: c.id,
          publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter }
      } catch { return undefined }
    })
  }

  /**
   * Consume the pending authentication and commit the verified credential update.
   * @param origin - origin of the pending ceremony.
   * @param proof - untrusted browser authentication response.
   * @returns true only after an observed commit while the ceremony remains live; the caller still owns Peer admission.
   */
  async verify(origin: string, proof: unknown): Promise<boolean> {
    const ticket = this.take('authentication', origin)
    if (ticket === undefined) return false
    const response = authenticationProof(proof)
    if (ticket.kind !== 'authentication' || response === undefined || response.id !== ticket.credentialId) {
      this.busy = false
      return false
    }
    return this.commit(ticket, async (stored) => {
      const current = enrollment(stored, this.principal)
      if (current === undefined || current.id !== ticket.credentialId) return undefined
      try {
        const result = await verifyAuthenticationResponse({
          response, expectedChallenge: ticket.challenge,
          expectedOrigin: origin, expectedRPID: RP_ID, requireUserVerification: true,
          credential: { id: current.id, publicKey: Buffer.from(current.publicKey, 'base64url'), counter: current.counter },
        })
        if (!result.verified || !result.authenticationInfo.userVerified
          || result.authenticationInfo.credentialID !== current.id) return undefined
        return { ...current, counter: result.authenticationInfo.newCounter }
      } catch { return undefined }
    })
  }
}
