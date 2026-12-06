import { link, mkdir, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import type { FsOpenedFile } from '@deepseek-ai/dsh-fs'
import type { PeerId, PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import WorkspaceFiles from '../src/index.ts'
import { openWorkspace } from './harness.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'workspace-test': { kind: 'workspace-test'; id: string }
  }
}

it.skipIf(process.platform !== 'win32')('requires actual live scope and independent opened root identity for qualified reads', async () => {
  const h = await openWorkspace('dsh-qualified-workspace-')
  const { ctx, scope, workspace, outside } = h
  const controller = new AbortController()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(RemoteAccessService)
    await ctx.plugin(TypertGateway)
    await ctx.plugin(WorkspaceFiles, {
      maxBytes: 8, maxFileBytes: 16, maxLines: 100, maxEntries: 100,
      search: { maxResults: 100, maxEntries: 1000, graceMs: 3000, timeoutMs: 30000, stderrMaxBytes: 65536 },
    })
    const live = await createLiveSession(ctx, { id: scope.sessionId, meta: { cwd: workspace } })
    const file = join(workspace, 'file.txt')
    await writeFile(file, 'one\r\ntwo\n')
    await writeFile(join(outside, 'secret.txt'), 'outside')
    await link(join(outside, 'secret.txt'), join(workspace, 'alias.txt'))
    await mkdir(join(workspace, 'child'))
    await writeFile(join(workspace, 'child', 'secret.txt'), 'inside')
    let rootIdentity: string | undefined
    await ctx.fs.readAdmittedFile(await ctx.fs.resolve(workspace), await ctx.fs.resolve(file), { kind: 'stat' }, (opened) => {
      rootIdentity = opened.rootIdentity
      return true
    })
    expect(rootIdentity).toBeDefined()
    let scopeAllowed = true, objectAllowed = false
    const policy = ctx.remoteAccess.registerPolicy('workspace-test', {
      bindings: () => [{
        role: { name: 'fixture', resource: 'session', actions: ['workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/stat', 'workspaceFiles/list', 'workspaceFiles/search', 'workspaceFiles/changes'] },
        resource: { kind: 'session', id: scope.sessionId },
      }],
      qualifyCall: async () => ({ kind: 'allow' }),
      qualifyObserved: (_request, observation) => {
        const cut = observation as { kind: string; session: typeof live; opened?: FsOpenedFile }
        const allow = scopeAllowed && cut.session === ctx.sessions.get(scope.sessionId)
          && (cut.kind === 'workspace-file-scope' || (cut.kind === 'workspace-file-opened' && objectAllowed
            && cut.opened?.rootIdentity === rootIdentity))
        return allow ? { kind: 'allow' } : { kind: 'deny', reason: 'no-allow' }
      },
    })
    const peer: PeerScope = { id: 'workspace-test' as PeerId, ctx, principal: { kind: 'workspace-test', id: 'guest' },
      interactions: 'answer', signal: controller.signal, dispose: async () => {} }
    const invoke = (method: string, args: Record<string, unknown>) => ctx.typertGateway.invoke({
      peer, namespace: 'workspaceFiles', method, args: { workspaceFileScopeId: scope.sessionId, ...args },
    })
    const read = (path: string, options = {}) => invoke('readBytes', { path, options })
    const deny = (call: Promise<unknown>) => expect(call).rejects.toMatchObject({ code: 'remote-access/denied' })
    const ordinary = vi.spyOn(ctx.fs, 'readBytes')
    const admitted = vi.spyOn(ctx.fs, 'readAdmittedFile')
    await deny(read('file.txt'))
    expect(ordinary).not.toHaveBeenCalled()
    objectAllowed = true
    scopeAllowed = false
    admitted.mockClear()
    await deny(read('file.txt'))
    expect(admitted).not.toHaveBeenCalled()
    scopeAllowed = true
    expect(await read('file.txt')).toMatchObject({ bytes: 9, data: Buffer.from('one\r\ntwo\n'), eof: true })
    expect(await read('file.txt', { range: { offset: 5, length: 3 } })).toMatchObject({ data: Buffer.from('two'), offset: 5, eof: false })
    expect(await invoke('read', { path: 'file.txt', range: {} })).toMatchObject({ text: 'one\ntwo', lines: 2 })
    expect(await invoke('stat', { path: 'file.txt' })).toMatchObject({ bytes: 9 })
    const readAdmitted = ctx.fs.readAdmittedFile.bind(ctx.fs)
    admitted.mockImplementationOnce(async (...args) => {
      const result = await readAdmitted(...args)
      objectAllowed = false
      return result
    })
    await deny(read('file.txt'))
    objectAllowed = true
    await deny(read(join(outside, 'secret.txt')))
    await deny(read('alias.txt'))
    await deny(read('file.txt', { baseFile: 'file.txt' }))
    await deny(invoke('list', { path: '.' }))
    await deny(invoke('search', { request: { query: 'file' } }))
    await rename(join(workspace, 'child'), join(workspace, 'previous'))
    await symlink(outside, join(workspace, 'child'), 'junction')
    try { await deny(read('child/secret.txt')) } finally { await unlink(join(workspace, 'child')) }
    await writeFile(join(workspace, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi')]))
    expect(await invoke('read', { path: 'bom.txt', range: {} })).toMatchObject({ text: 'hi' })
    await writeFile(join(workspace, 'too-large.txt'), 'a'.repeat(17))
    await expect(invoke('read', { path: 'too-large.txt', range: {} })).rejects.toMatchObject({ code: 'workspace-file/too-large' })
    await writeFile(join(workspace, 'invalid.txt'), Buffer.from([0xff]))
    await expect(invoke('read', { path: 'invalid.txt', range: {} })).rejects.toMatchObject({ code: 'workspace-file/not-text' })
    await deny((async () => {
      const stream = await ctx.typertGateway.stream({ peer, namespace: 'workspaceFiles', method: 'changes',
        args: { workspaceFileScopeId: scope.sessionId, path: 'file.txt' }, signal: controller.signal })
      const iterator = stream[Symbol.asyncIterator]()
      try { return await iterator.next() } finally { await iterator.return?.() }
    })())
    await rename(workspace, join(workspace, '..', 'retired'))
    await mkdir(workspace)
    await writeFile(file, 'replacement')
    await deny(read('file.txt'))
    expect(ordinary).not.toHaveBeenCalled()
    policy()
  } finally {
    controller.abort()
    await ctx.fiber.dispose()
    await h.dispose()
  }
})
