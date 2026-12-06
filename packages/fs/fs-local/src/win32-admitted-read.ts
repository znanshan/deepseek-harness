/**
 * Restricted local-drive reads. Pin each ordinary ancestor and read only the
 * admitted native file handle. This is not the ordinary Desktop path contract.
 * @module @deepseek-ai/dsh-fs-local/win32-admitted-read
 */
import { constants } from 'node:buffer'
import { isAbsolute, join, parse, relative, resolve, toNamespacedPath } from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FsAdmittedRead, FsInfo, FsOpenedFile, FsTarget } from '@deepseek-ai/dsh-fs'

type Handle = number | bigint

async function bindings() {
  const koffi = (await import('koffi')).default
  const kernel = koffi.load('kernel32.dll')
  return {
    create: kernel.func('__stdcall', 'CreateFileW', 'intptr', ['str16', 'uint', 'uint', 'void*', 'uint', 'uint', 'void*']) as
      (path: string, access: number, share: number, security: null, disposition: number, flags: number, template: null) => Handle,
    close: kernel.func('__stdcall', 'CloseHandle', 'int', ['intptr']) as (handle: Handle) => number,
    info: kernel.func('__stdcall', 'GetFileInformationByHandle', 'int', ['intptr', 'void*']) as (handle: Handle, data: Buffer) => number,
    finalPath: kernel.func('__stdcall', 'GetFinalPathNameByHandleW', 'uint', ['intptr', 'void*', 'uint', 'uint']) as
      (handle: Handle, data: Buffer, chars: number, flags: number) => number,
    read: kernel.func('__stdcall', 'ReadFile', 'int', ['intptr', 'void*', 'uint', 'void*', 'void*']) as
      (handle: Handle, data: Buffer, size: number, count: Buffer, overlapped: null) => number,
    seek: kernel.func('__stdcall', 'SetFilePointerEx', 'int', ['intptr', 'int64', 'void*', 'uint']) as
      (handle: Handle, offset: bigint, result: null, method: number) => number,
    drive: kernel.func('__stdcall', 'GetDriveTypeW', 'uint', ['str16']) as (path: string) => number,
    type: kernel.func('__stdcall', 'GetFileType', 'uint', ['intptr']) as (handle: Handle) => number,
    volumeInfo: kernel.func('__stdcall', 'GetVolumeInformationByHandleW', 'int', ['intptr', 'void*', 'uint', 'void*', 'void*', 'void*', 'void*', 'uint']) as
      (handle: Handle, label: null, labelSize: number, serial: null, maxComponent: null,
        flags: null, fileSystem: Buffer, fsSize: number) => number,
  }
}

const deny = (): never => { throw new FsError('opened file is not admitted', 'FS_PERMISSION_DENIED') }
function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new FsError('read aborted', 'FS_ABORTED')
}
function bounded(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= constants.MAX_LENGTH
}
function localPath(target: FsTarget): string {
  const path = String(target.targetKey)
  if (!/^[A-Za-z]:\\/.test(path) || resolve(path) !== path || path.slice(2).includes(':')) return deny()
  return path
}
function identity(info: Buffer): string {
  return [info.readUInt32LE(28), info.readUInt32LE(44), info.readUInt32LE(48)].join(':')
}
function sizeOf(info: Buffer): number {
  const size = Number((BigInt(info.readUInt32LE(32)) << 32n) | BigInt(info.readUInt32LE(36)))
  if (!Number.isSafeInteger(size)) throw new FsError('file size is not representable', 'FS_TOO_LARGE')
  return size
}

/** Read a regular, single-link file under pinned ordinary local directories.
 * @param root - trusted resolved directory.
 * @param target - resolved file candidate.
 * @param request - bounded operation.
 * @param admit - trusted actual-object callback.
 * @param signal - cancellation between bounded native operations.
 * @returns metadata and bytes of the admitted handle.
 */
export async function readAdmittedFileWin32(
  root: FsTarget, target: FsTarget, request: FsAdmittedRead,
  admit: (opened: FsOpenedFile) => boolean, signal?: AbortSignal,
): Promise<{ info: FsInfo; data: Uint8Array }> {
  checkSignal(signal)
  if (request.kind === 'whole' && !bounded(request.maxBytes)
      || request.kind === 'range' && (!bounded(request.length) || !Number.isSafeInteger(request.offset)
        || request.offset < 0 || !Number.isSafeInteger(request.offset + request.length))) return deny()
  const rootPath = localPath(root), targetPath = localPath(target)
  const child = relative(rootPath, targetPath)
  // Exact prefix also refuses case-folded sibling directories in case-sensitive namespaces.
  if (!child || child === '..' || child.startsWith('..\\') || isAbsolute(child)
    || !targetPath.startsWith(rootPath.endsWith('\\') ? rootPath : rootPath + '\\')) return deny()
  const volume = parse(rootPath).root
  if (rootPath === volume) return deny()
  const api = await bindings()
  checkSignal(signal)
  if (api.drive(volume) !== 3) return deny()
  const held: Handle[] = []
  const metadata = (handle: Handle): Buffer => {
    const data = Buffer.alloc(52)
    if (api.info(handle, data) === 0) return deny()
    return data
  }
  const open = (path: string, directory: boolean): { handle: Handle; data: Buffer } => {
    checkSignal(signal)
    // Deny write/delete sharing and never follow a final reparse component.
    const handle = api.create(toNamespacedPath(path), 0x80000000, 1, null, 3, 0x02200000, null)
    if ([0n, -1n, 0xffffffffffffffffn].includes(BigInt(handle))) return deny()
    held.push(handle)
    const data = metadata(handle), attrs = data.readUInt32LE(0)
    if ((attrs & 0x400) !== 0 || ((attrs & 0x10) !== 0) !== directory || api.type(handle) !== 1) return deny()
    const pathBuffer = Buffer.alloc(32768 * 2)
    const count = api.finalPath(handle, pathBuffer, 32768, 0)
    if (count === 0 || count >= 32768 || pathBuffer.toString('utf16le', 0, count * 2) !== toNamespacedPath(path)) return deny()
    return { handle, data }
  }
  try {
    let path = volume
    let rootId: string | undefined
    const segments = relative(volume, targetPath).split('\\')
    for (const segment of segments.slice(0, -1)) {
      path = join(path, segment)
      const { handle, data } = open(path, true)
      if (path === rootPath) {
        const fsName = Buffer.alloc(64)
        if (api.volumeInfo(handle, null, 0, null, null, null, fsName, 32) === 0
          || fsName.toString('utf16le').split('\0')[0] !== 'NTFS') return deny()
        rootId = identity(data)
      }
    }
    if (rootId === undefined) return deny()
    const { handle, data: initial } = open(targetPath, false)
    if (initial.readUInt32LE(40) !== 1 || identity(initial).split(':')[0] !== rootId.split(':')[0]) return deny()
    const size = sizeOf(initial)
    const info: FsInfo = Object.freeze({ type: 'file', size, version: FsVersion('opened-win32:' + initial.subarray(0, 12).toString('hex') + initial.subarray(20).toString('hex')) })
    const opened: FsOpenedFile = Object.freeze({ root: Object.freeze({ ...root }), target: Object.freeze({ ...target }),
      rootIdentity: rootId, fileIdentity: identity(initial), info })
    const check = (): void => {
      checkSignal(signal)
      let allowed = false
      try { allowed = admit(opened) === true } catch { /* A failed trusted decision grants nothing. */ }
      if (!allowed) deny()
      checkSignal(signal)
      // ReadFile itself can update last-access time. Compare every other field.
      const now = metadata(handle)
      if (!now.subarray(0, 12).equals(initial.subarray(0, 12))
        || !now.subarray(20).equals(initial.subarray(20))) deny()
    }
    check()
    if (request.kind === 'whole' && size > request.maxBytes) throw new FsError('file exceeds admitted byte cap', 'FS_TOO_LARGE')
    const offset = request.kind === 'range' ? request.offset : 0
    const length = request.kind === 'stat' ? 0 : request.kind === 'whole' ? size : Math.min(request.length, Math.max(0, size - offset))
    if (length > 0 && api.seek(handle, BigInt(offset), null, 0) === 0) return deny()
    const bytes = Buffer.alloc(length), count = Buffer.alloc(4)
    let read = 0
    while (read < length) {
      check()
      const chunk = bytes.subarray(read, Math.min(length, read + 65536))
      if (api.read(handle, chunk, chunk.length, count, null) === 0) return deny()
      const actual = count.readUInt32LE(0)
      if (actual === 0 || actual > chunk.length) return deny()
      read += actual
      await yieldTurn()
    }
    check()
    return { info, data: bytes }
  } finally {
    let failed = false
    for (const handle of held.reverse()) {
      try { if (api.close(handle) === 0) failed = true } catch { failed = true }
    }
    if (failed) throw new FsError('opened file release failed', 'FS_IO_ERROR')
  }
}
