import type { Client, SFTPWrapper, Stats } from 'ssh2'
import type { RemoteEntry, RemoteEntryType, RemoteListing } from '#types'

/**
 * Browsing and reading files on the remote host over SFTP, on the connection
 * a live session already holds: no second sign-in, and exactly the
 * permissions of the remote user.
 *
 * The paths here belong to the remote host, never to this server, so they do
 * not go through resolveInsideAny: whoever holds the session can already read
 * the same files by typing `cat`.
 */

/** How long opening or listing may take. The transfer itself has no limit. */
const OPERATION_TIMEOUT_MS = 20_000
/** Entries sent to the browser; beyond that the user types the path. */
export const MAX_ENTRIES = 2000
// Several small reads in flight at once: with one at a time, the speed would
// be capped by the round trip to the host. 32 KB is what every server accepts.
const READ_BYTES = 32 * 1024
const READS_IN_FLIGHT = 8

const NO_SUCH_FILE = 2
const PERMISSION_DENIED = 3

/** A problem with the remote path or host, worded for the user. */
export class RemoteFileError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'RemoteFileError'
    this.status = status
  }
}

export function translate(error: unknown): RemoteFileError {
  if (error instanceof RemoteFileError) return error
  const { code, message } = error as { code?: unknown; message?: string }
  if (code === NO_SUCH_FILE) return new RemoteFileError('That path does not exist on the host', 404)
  if (code === PERMISSION_DENIED) {
    return new RemoteFileError('The remote user has no permission to read that path', 403)
  }
  return new RemoteFileError(`The host could not complete it: ${message ?? 'unknown error'}`, 502)
}

export function call<T>(start: (done: (error: unknown, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    start((error, value) => (error ? reject(error as Error) : resolve(value)))
  })
}

export function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      reject(new RemoteFileError('The host did not answer in time', 504))
    }, OPERATION_TIMEOUT_MS)

    client.sftp((error, sftp) => {
      clearTimeout(timer)
      if (error) {
        reject(
          new RemoteFileError('This host does not offer file transfer (its SFTP service is off)', 502),
        )
        return
      }
      // An 'error' event with no listener would bring the process down. The
      // pending requests are rejected on their own when the channel closes.
      sftp.on('error', () => undefined)
      if (expired) sftp.end()
      else resolve(sftp)
    })
  })
}

/** Runs an operation with a deadline; closing the channel cancels it. */
export async function withDeadline<T>(sftp: SFTPWrapper, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RemoteFileError('The host did not answer in time', 504))
      sftp.end()
    }, OPERATION_TIMEOUT_MS)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** Empty and `~` mean the home folder, which is where SFTP starts. */
export function toSftpPath(path: string): string {
  if (path === '' || path === '~' || path === '~/') return '.'
  return path.startsWith('~/') ? `./${path.slice(2)}` : path
}

function typeOf(stats: Stats): RemoteEntryType {
  if (stats.isDirectory()) return 'directory'
  return stats.isFile() ? 'file' : 'other'
}

function toEntry(name: string, stats: Stats): RemoteEntry {
  return Object.freeze({
    name,
    type: typeOf(stats),
    size: stats.size ?? 0,
    modifiedAt: stats.mtime ? new Date(stats.mtime * 1000).toISOString() : null,
  })
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

function byTypeThenName(a: RemoteEntry, b: RemoteEntry): number {
  if ((a.type === 'directory') !== (b.type === 'directory')) return a.type === 'directory' ? -1 : 1
  return a.name.localeCompare(b.name)
}

async function readListing(sftp: SFTPWrapper, requested: string): Promise<RemoteListing> {
  const path = await call<string>((done) => sftp.realpath(toSftpPath(requested), done))
  const stats = await call<Stats>((done) => sftp.stat(path, done))
  if (!stats.isDirectory()) {
    return Object.freeze({ path, isFile: stats.isFile(), entries: Object.freeze([]), truncated: false })
  }

  const found = await call<{ filename: string; attrs: unknown }[]>((done) =>
    sftp.readdir(path, (error, list) => done(error, list)),
  )
  // The names come from the host: one with a slash would point elsewhere.
  const usable = found.filter(
    ({ filename }) => filename !== '' && filename !== '.' && filename !== '..' && !filename.includes('/'),
  )
  const entries = await Promise.all(
    usable.slice(0, MAX_ENTRIES).map(async ({ filename, attrs }) => {
      const own = attrs as Stats
      if (!own.isSymbolicLink()) return toEntry(filename, own)
      // A link is shown as what it points to; a broken one, as "other".
      const target = await call<Stats>((done) =>
        sftp.stat(`${path === '/' ? '' : path}/${filename}`, done),
      ).catch(() => own)
      return toEntry(filename, target)
    }),
  )
  return Object.freeze({
    path,
    isFile: false,
    entries: Object.freeze(entries.sort(byTypeThenName)),
    truncated: usable.length > MAX_ENTRIES,
  })
}

export async function listRemote(client: Client, path: string): Promise<RemoteListing> {
  const sftp = await openSftp(client)
  try {
    return await withDeadline(sftp, readListing(sftp, path))
  } catch (error) {
    throw translate(error)
  } finally {
    sftp.end()
  }
}

export interface RemoteDownload {
  readonly path: string
  readonly name: string
  /** Null when the host reports no size, as with the files in /proc. */
  readonly size: number | null
  /** File content, read as the browser consumes it. */
  readonly body: ReadableStream<Uint8Array>
  /** Ends the transfer; harmless once it has finished. */
  readonly abort: (reason: string) => void
}

async function openFile(sftp: SFTPWrapper, requested: string) {
  const path = await call<string>((done) => sftp.realpath(toSftpPath(requested), done))
  // Checked before opening: opening a pipe would hang, and a device never ends.
  const before = await call<Stats>((done) => sftp.stat(path, done))
  if (before.isDirectory()) throw new RemoteFileError('That is a folder: only files can be downloaded', 422)
  if (!before.isFile()) throw new RemoteFileError('Only regular files can be downloaded', 422)

  const handle = await call<Buffer>((done) => sftp.open(path, 'r', done))
  const stats = await call<Stats>((done) => sftp.fstat(handle, done))
  if (!stats.isFile()) throw new RemoteFileError('Only regular files can be downloaded', 422)
  return { path, handle, size: stats.size > 0 ? stats.size : null }
}

/** Reads up to `length` bytes from `position`; empty at the end of the file. */
async function readChunk(
  sftp: SFTPWrapper,
  handle: Buffer,
  position: number,
  length: number,
): Promise<Uint8Array> {
  const buffer = Buffer.alloc(length)
  const offsets = Array.from({ length: Math.ceil(length / READ_BYTES) }, (_, index) => index * READ_BYTES)
  const counts = await Promise.all(
    offsets.map((offset) =>
      call<number>((done) =>
        sftp.read(handle, buffer, offset, Math.min(READ_BYTES, length - offset), position + offset, done),
      ),
    ),
  )
  // After a short read there is a gap: only what precedes it is contiguous,
  // and the next chunk continues from there.
  const short = counts.findIndex((count, index) => count < Math.min(READ_BYTES, length - offsets[index]!))
  const usable = short === -1 ? length : offsets[short]! + counts[short]!
  return buffer.subarray(0, usable)
}

/**
 * Opens a remote file for download. `onEnd` runs exactly once when the
 * transfer finishes, fails or is cancelled. It does not run if this throws.
 */
export async function openRemoteDownload(
  client: Client,
  requested: string,
  onEnd: (warning: string | null) => void,
): Promise<RemoteDownload> {
  const sftp = await openSftp(client)
  const file = await withDeadline(sftp, openFile(sftp, requested)).catch((error: unknown) => {
    sftp.end()
    throw translate(error)
  })

  let ended = false
  let position = 0
  let abort: (reason: string) => void = () => undefined

  const finish = (): void => {
    if (ended) return
    ended = true
    // Closing the channel also releases the remote file handle.
    sftp.end()
    onEnd(null)
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = (reason) => {
        if (ended) return
        controller.error(new Error(reason))
        finish()
      }
    },
    async pull(controller) {
      const wanted = READ_BYTES * READS_IN_FLIGHT
      // Never beyond the announced size: a log keeps growing while it is read.
      const length = file.size === null ? wanted : Math.min(wanted, file.size - position)
      try {
        const chunk = await readChunk(sftp, file.handle, position, length)
        if (ended) return
        if (chunk.byteLength === 0) {
          // Shorter than announced: an error, so that the browser does not
          // present a cut file as complete.
          if (file.size !== null) throw new Error('The remote file shrank while it was being read')
          controller.close()
          finish()
          return
        }
        position += chunk.byteLength
        controller.enqueue(chunk)
        if (position === file.size) {
          controller.close()
          finish()
        }
      } catch (error) {
        if (ended) return
        controller.error(error)
        finish()
      }
    },
    cancel: finish,
  })

  return {
    path: file.path,
    name: baseName(file.path),
    size: file.size,
    body,
    abort: (reason) => abort(reason),
  }
}

/**
 * Content-Disposition for a name chosen by the remote host. Control and
 * direction-changing characters are dropped: they could split the header or
 * disguise the extension.
 */
export function attachmentHeader(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]/gu, '_') || 'download'
  const ascii = clean.replace(/[^\x20-\x7e]|["%]/g, '_')
  const encoded = encodeURIComponent(clean).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
