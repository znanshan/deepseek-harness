/** Actual Loader, native WebServer, Credentials and Connection; no real enrollment. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished } from 'vitest'
import * as Verified from '../src/verified-browser.ts'
import * as Token from '../src/index.ts'
import { BrowserAuth } from '../src/browser-auth.ts'

const carrier = Object.freeze({ kind: 'fixture-carrier', id: 'install' }) as unknown as Principal
const subject = Object.freeze({ kind: 'fixture-verified', id: 'browser' }) as unknown as Principal

async function composed(selected: Principal | undefined = subject, token = false) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-verified-plugin-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    if (!isAbsolute(root) || dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('dsh-verified-plugin-'))
      throw new Error('unexpected fixture cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  const profile: ProfileContext = {
    name: 'fixture', carrierPrincipal: carrier,
    ...(selected === undefined ? {} : { verifiedBrowserPrincipal: selected }),
    dir: root, patchPath: join(root, 'cordis.yml'), installAnchor: root,
    cwd: root, home: root, startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  ctx.provide('profileContext', Object.freeze(profile))
  const listeners = new Set<() => void>()
  let ready = false
  ctx.provide('appReady', {
    onReady(listener) {
      if (ready) listener()
      else listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  const path = join(root, 'cordis.yml')
  await writeFile(path, [
    { name: 'cordis:credentials', config: { path: join(root, '.credentials.yaml'), watch: false } },
    { name: 'cordis:webserver', config: { host: '127.0.0.1', port: 0 } },
    { name: 'cordis:connection' },
    { id: 'verified', name: 'cordis:verified' },
    ...(token ? [{ id: 'token', name: 'cordis:token' }] : []),
  ].map(row => `- ${JSON.stringify(row)}`).join('\n') + '\n')
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, credentials: LocalCredentials,
    webserver: WebServer, connection: Connection, verified: Verified, token: Token })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href } })
  await ctx.loader.await()
  const origin = 'http://localhost:' + String(ctx.webServer.port)
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/',
    resource: async (_request, peer) => Response.json({ principal: peer?.principal }),
  }))
  return { ctx, origin, commit() { ready = true; for (const listener of listeners) listener(); listeners.clear() } }
}

it('keeps readiness, browser proof and resource admission separate in the actual Loader', async () => {
  const { ctx, origin, commit } = await composed()
  const service = ctx.verifiedBrowserAuthentication
  expect(service.principal).toEqual(subject)
  expect(Object.isFrozen(service.principal)).toBe(true)
  expect(ctx.connection.browserPeer.principal).toEqual({ kind: 'owner' })
  expect(await service.beginVerifiedBrowserEnrollment()).toBeUndefined()
  expect(await service.beginVerifiedBrowserAuthentication()).toBeUndefined()
  const entries: unknown[] = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', origin + '/', entries as never[])
  expect(entries).toEqual([])
  // Even a valid synthetic token constructed by the trusted fixture is not
  // accepted when Token is not mounted. Never log or persist this URL.
  const auth = await BrowserAuth.create(ctx[Context.root], ctx.credentials, 30)
  for (const url of [origin + '/', auth.authenticatedUrl(origin + '/'), auth.authenticatedUrl(origin + '/connect')]) {
    const response = await fetch(url, { redirect: 'manual' })
    expect([401, 404]).toContain(response.status)
    expect(response.headers.has('set-cookie')).toBe(false)
    await response.body?.cancel()
  }
  commit()
  expect((await service.beginVerifiedBrowserEnrollment())?.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/u)
  expect(await service.completeVerifiedBrowserEnrollment({ invalid: true })).toBe(false)
  expect(await service.beginVerifiedBrowserAuthentication()).toBeUndefined()
  expect(ctx.connection.admit({ headers: { host: new URL(origin).host } })).toEqual({ rejection: 401 })
  service.revokeVerifiedBrowser()
  expect(await service.beginVerifiedBrowserEnrollment()).toBeUndefined()
})

it('refuses default Token even when it is erroneously included with the verified launcher selection', async () => {
  const { ctx, origin, commit } = await composed(subject, true)
  commit()
  const token = [...ctx.loader.entries()].find(entry => entry.options.id === 'token')
  expect(token).toBeDefined()
  expect(token?.fiber?.state).not.toBe(2)
  const auth = await BrowserAuth.create(ctx[Context.root], ctx.credentials, 30)
  const response = await fetch(auth.authenticatedUrl(origin + '/'), { redirect: 'manual' })
  expect(response.status).toBe(401)
  expect(response.headers.has('set-cookie')).toBe(false)
  await response.body?.cancel()
})

it('does not mount verified authentication for an owner selection', async () => {
  const { ctx } = await composed(Object.freeze({ kind: 'owner' }))
  expect(ctx.get('verifiedBrowserAuthentication')).toBeUndefined()
})
