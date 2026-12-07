/** Optional verified-browser authentication provider. The default Token plugin is not mounted in this profile. */
import { randomUUID } from 'node:crypto'
import { symbols, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ConnectionTrustRequest, PeerScope } from '@deepseek-ai/dsh-client-connection'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { BrowserAuth } from './browser-auth.ts'
import { VerifiedBrowserCredentials } from './verified-browser-credentials.ts'
import type { ConnectionIndexRequest, ConnectionIndexResponse } from './types.ts'

export const name = 'host-authentication-verified-browser'
export const inject = ['connection', 'connection.authentication', 'credentials', 'webServer']

export interface Config {
  /** Absolute signed browser lease lifetime, in days. */
  cookieMaxAgeDays: number
}

function originalOf(value: object | undefined): unknown {
  if (value === undefined) return undefined
  const original: unknown = Reflect.get(value, symbols.original)
  return original ?? value
}
export const Config: z<Config> = z.object({
  cookieMaxAgeDays: z.natural().min(1).default(30),
})

/** Trusted in-process ceremony operations. Never a Remote or a grant issuer. */
export interface VerifiedBrowserAuthentication {
  readonly principal: Principal
  beginVerifiedBrowserEnrollment(): Promise<{ readonly challenge: string } | undefined>
  completeVerifiedBrowserEnrollment(proof: unknown): Promise<boolean>
  beginVerifiedBrowserAuthentication(): Promise<{ readonly challenge: string; readonly credentialId: string } | undefined>
  completeVerifiedBrowser(request: ConnectionIndexRequest, response: ConnectionIndexResponse, proof: unknown): Promise<void>
  /** Seal immediately without deleting the durable registration or cancelling accepted work. */
  revokeVerifiedBrowser(): void
  /** Seal and then delete the durable registration. Deletion failure rejects. */
  revokeVerifiedBrowserRegistration(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    verifiedBrowserAuthentication: VerifiedBrowserAuthentication
  }
}

function nonOwnerKind(value: { readonly kind: string } | undefined): string | undefined {
  if (value === undefined || !Object.isFrozen(value) || value.kind === 'owner' || !value.kind.trim()) return undefined
  return value.kind
}

function header(request: ConnectionTrustRequest, key: string): string | undefined {
  if (request.headers instanceof Headers) return request.headers.get(key) ?? undefined
  const value = request.headers[key]
  return typeof value === 'string' ? value : undefined
}

function refuse(response: ConnectionIndexResponse, status: 401 | 403): void {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
  response.end(status === 401 ? 'unauthorized' : 'forbidden')
}

/**
 * Mount the independently selected provider with the existing native credential,
 * WebServer and Connection owners. No launch-token exchange or /connect route
 * is registered by this entry. Selection alone cannot authenticate a request.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const profile = ctx.get('profileContext')
  const principal = profile?.verifiedBrowserPrincipal
  const kind = nonOwnerKind(principal)
  const carrierKind = nonOwnerKind(profile?.carrierPrincipal)
  const ready = ctx.get('appReady')
  const server = ctx.webServer
  if (principal === undefined || kind === undefined || carrierKind === undefined || kind === carrierKind
    || ready === undefined || server.host !== '127.0.0.1' || server.protocol !== 'http:')
    throw new Error('host-authentication-verified-browser: explicit distinct local launcher selection required')

  // Reuse the native signed-cookie format and credential record, without
  // mounting Token or exposing its launch-token operations.
  const auth = await BrowserAuth.create(ctx, ctx.credentials, config.cookieMaxAgeDays)
  const owner = new VerifiedBrowserCredentials(ctx, principal)
  let committed = false
  let peer: PeerScope | undefined
  let lease: string | undefined
  const origin = (): string | undefined => {
    const port = server.port
    return originalOf(ctx.get('webServer')) === originalOf(server) && server.host === '127.0.0.1'
      && server.protocol === 'http:' && port !== undefined && port > 0
      ? 'http://localhost:' + String(port) : undefined
  }
  const active = (): boolean => committed && !owner.isSealed
    && originalOf(ctx.get('appReady')) === originalOf(ready)
    && ctx.get('profileContext') === profile && profile?.verifiedBrowserPrincipal === principal
  const audience = (request: ConnectionTrustRequest, expected: string): boolean =>
    header(request, 'host') === new URL(expected).host
    && (header(request, 'origin') === undefined || header(request, 'origin') === expected)
    && header(request, 'sec-fetch-site') !== 'cross-site'
    && !request.signal?.aborted && !request.socket?.destroyed
  const selectedOrigin = (): string | undefined => active() ? origin() : undefined
  const seal = (): void => { lease = undefined; owner.seal() }
  ctx.effect(() => {
    const cancel = ready.onReady(() => { committed = true })
    return () => { committed = false; seal(); cancel() }
  }, 'host-authentication-verified-browser: readiness and lease')

  ctx.connection.authentication.register({
    authenticate(request) {
      const expected = selectedOrigin()
      if (expected === undefined || lease === undefined || peer === undefined || peer.signal.aborted
        || !audience(request, expected)) return undefined
      return auth.authenticateVerifiedBrowser(request, false) === lease ? peer : undefined
    },
  })

  const service: VerifiedBrowserAuthentication = Object.freeze({
    principal,
    async beginVerifiedBrowserEnrollment() {
      const expected = selectedOrigin()
      if (expected === undefined) return undefined
      const ticket = await owner.beginEnrollment(expected)
      if (selectedOrigin() !== expected) { seal(); return undefined }
      return ticket
    },
    async completeVerifiedBrowserEnrollment(proof: unknown) {
      const expected = selectedOrigin()
      return expected !== undefined && await owner.completeEnrollment(expected, proof) && selectedOrigin() === expected
    },
    async beginVerifiedBrowserAuthentication() {
      const expected = selectedOrigin()
      if (expected === undefined) return undefined
      const ticket = await owner.beginAuthentication(expected)
      if (selectedOrigin() !== expected) { seal(); return undefined }
      return ticket
    },
    async completeVerifiedBrowser(request: ConnectionIndexRequest, response: ConnectionIndexResponse, proof: unknown) {
      const expected = selectedOrigin()
      if (expected === undefined) { refuse(response, 401); return }
      if (!audience(request, expected) || request.method !== 'POST' || header(request, 'origin') !== expected) {
        refuse(response, 403); return
      }
      if (!await owner.verify(expected, proof) || selectedOrigin() !== expected || !audience(request, expected)) {
        refuse(response, 401); return
      }
      // Rotate the lease, not the Peer. Gateway independently rechecks each
      // new logical stream, while already admitted work keeps its lifecycle.
      peer ??= ctx.connection.createPeer({ principal })
      if (peer.signal.aborted) { refuse(response, 401); return }
      const next = randomUUID()
      lease = next
      try { auth.issueVerifiedBrowser(request, response, false, next) }
      catch (error) { if (lease === next) lease = undefined; throw error }
    },
    revokeVerifiedBrowser: seal,
    async revokeVerifiedBrowserRegistration() {
      seal()
      await owner.revoke()
    },
  })
  ctx.provide('verifiedBrowserAuthentication', service)
}
