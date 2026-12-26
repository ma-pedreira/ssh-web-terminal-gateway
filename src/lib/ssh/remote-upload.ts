import { randomBytes } from 'node:crypto'
import type { Client, SFTPWrapper, Stats } from 'ssh2'
import { call, openSftp, RemoteFileError, toSftpPath, translate, withDeadline } from '#lib/ssh/remote-files'

/**
 * Writing files on the remote host over SFTP.
 *
 * The content goes to a hidden temporary file beside the destination and is
 * renamed at the end: a cut upload never leaves half a file under the real
 * name, nor damages the one that was there.
 */

const WRITE_BYTES = 32 * 1024
const WRITES_IN_FLIGHT = 16
/** A browser that sends nothing for this long is gone. */
const STALL_TIMEOUT_MS = 60_000
const PERMISSION_DENIED = 3
const NO_SUCH_FILE = 2

export interface UploadTarget {
  /** Folder on the remote host. */
  readonly folder: string
  readonly name: string
  readonly overwrite: boolean
}

export interface UploadResult {
  readonly path: string
  readonly size: number
  readonly replaced: boolean
}

function explain(error: unknown): RemoteFileError {
  if ((error as { code?: unknown }).code === PERMISSION_DENIED) {
    return new RemoteFileError('The remote user has no permission to write in that folder', 403)
  }
  return translate(error)
}

function alreadyExists(name: string): RemoteFileError {
  return new RemoteFileError(`"${name}" already exists in that folder`, 409)
}

function statOrNull(sftp: SFTPWrapper, path: string): Promise<Stats | null> {
  return call<Stats>((done) => sftp.stat(path, done)).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === NO_SUCH_FILE) return null
    throw error
  })
}

interface Prepared {
  readonly destination: string
  readonly temporary: string
  readonly handle: Buffer
  /** Permissions of the file being replaced, or null for a new one. */
  readonly mode: number | null
}

/** Checks the destination and creates the temporary file beside it. */
async function prepare(sftp: SFTPWrapper, target: UploadTarget): Promise<Prepared> {
  const folder = await call<string>((done) => sftp.realpath(toSftpPath(target.folder), done))
  const folderStats = await call<Stats>((done) => sftp.stat(folder, done))
  if (!folderStats.isDirectory()) throw new RemoteFileError('The destination is not a folder', 422)

  const wanted = `${folder === '/' ? '' : folder}/${target.name}`
  const existing = await statOrNull(sftp, wanted)
  if (existing && !existing.isFile()) {
    throw new RemoteFileError(`"${target.name}" exists there and is not a regular file`, 422)
  }
  if (existing && !target.overwrite) throw alreadyExists(target.name)

  // Through a link, the file it points to is replaced, not the link.
  const destination = existing ? await call<string>((done) => sftp.realpath(wanted, done)) : wanted
  const parent = destination.slice(0, destination.lastIndexOf('/'))
  const temporary = `${parent}/.ssh-web-${randomBytes(8).toString('hex')}.part`
  // Private while it replaces something: the old file may not have been
  // readable by everyone. 'wx' refuses to write through anything planted there.
  const handle = await call<Buffer>((done) =>
    existing ? sftp.open(temporary, 'wx', 0o600, done) : sftp.open(temporary, 'wx', done),
  )
  return { destination, temporary, handle, mode: existing ? existing.mode & 0o777 : null }
}

async function discard(sftp: SFTPWrapper, prepared: Prepared): Promise<void> {
  await call<void>((done) => sftp.close(prepared.handle, (error) => done(error, undefined))).catch(() => undefined)
  await call<void>((done) => sftp.unlink(prepared.temporary, (error) => done(error, undefined))).catch(
    () => undefined,
  )
}

/**
 * Removes the temporary file after a failure. When the host closed the
 * channel, as it does if its SFTP process dies, it takes a new one.
 */
async function cleanUp(client: Client, sftp: SFTPWrapper, closed: boolean, prepared: Prepared): Promise<void> {
  if (!closed) {
    await withDeadline(sftp, discard(sftp, prepared))
    return
  }
  const fresh = await openSftp(client)
  try {
    await withDeadline(
      fresh,
      call<void>((done) => fresh.unlink(prepared.temporary, (error) => done(error, undefined))),
    )
  } finally {
    fresh.end()
  }
}

async function publish(sftp: SFTPWrapper, prepared: Prepared, target: UploadTarget): Promise<void> {
  const { destination, temporary, handle, mode } = prepared
  const step = (start: (done: (error?: Error | null) => void) => void) =>
    call<void>((done) => start((error) => done(error, undefined)))

  if (mode !== null) await step((done) => sftp.fchmod(handle, mode, done))
  await step((done) => sftp.close(handle, done))

  if (!target.overwrite) {
    // The standard rename refuses to replace: whatever appeared under that
    // name during the upload is safe.
    await step((done) => sftp.rename(temporary, destination, done)).catch(async (error: unknown) => {
      const taken = await call<Stats>((done) => sftp.lstat(destination, done)).catch(() => null)
      throw taken ? alreadyExists(target.name) : error
    })
    return
  }
  try {
    await step((done) => sftp.ext_openssh_rename(temporary, destination, done))
  } catch (error) {
    // ssh2 throws without a status code when the server lacks the extension:
    // only then is the old file removed first.
    if ((error as { code?: unknown }).code !== undefined) throw error
    await step((done) => sftp.unlink(destination, done)).catch(() => undefined)
    await step((done) => sftp.rename(temporary, destination, done))
  }
}

async function nextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: NodeJS.Timeout | undefined
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new RemoteFileError('The upload stopped arriving', 408)),
      STALL_TIMEOUT_MS,
    )
  })
  try {
    return await Promise.race([reader.read(), stalled])
  } finally {
    clearTimeout(timer)
  }
}

/** Writes the whole body, several blocks at a time. Returns the bytes written. */
async function writeBody(
  sftp: SFTPWrapper,
  handle: Buffer,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<number> {
  const inFlight = new Set<Promise<void>>()
  let failed: { readonly error: unknown } | null = null
  let position = 0

  const check = (): void => {
    if (failed) throw failed.error
    if (signal.aborted) throw signal.reason
  }

  try {
    for (;;) {
      check()
      const { done, value } = await nextChunk(reader)
      check()
      if (done) break
      const data = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      for (let offset = 0; offset < data.byteLength; offset += WRITE_BYTES) {
        const length = Math.min(WRITE_BYTES, data.byteLength - offset)
        const at = position
        const write: Promise<void> = call<void>((finished) =>
          sftp.write(handle, data, offset, length, at, (error) => finished(error, undefined)),
        )
          .catch((error: unknown) => {
            failed ??= { error }
          })
          .finally(() => inFlight.delete(write))
        inFlight.add(write)
        position += length
        // Waiting here is what slows the browser down to the host's pace.
        if (inFlight.size >= WRITES_IN_FLIGHT) await Promise.race(inFlight)
        check()
      }
    }
  } finally {
    await Promise.all(inFlight)
  }
  check()
  return position
}

/**
 * Checks that the upload can be done by creating and removing the temporary
 * file. The browser asks this first, before sending a large body.
 */
export async function checkRemoteUpload(client: Client, target: UploadTarget): Promise<void> {
  const sftp = await openSftp(client)
  try {
    const prepared = await withDeadline(sftp, prepare(sftp, target))
    await withDeadline(sftp, discard(sftp, prepared))
  } catch (error) {
    throw explain(error)
  } finally {
    sftp.end()
  }
}

/** Uploads `body`, which must be exactly `size` bytes long. */
export async function uploadRemote(
  client: Client,
  target: UploadTarget,
  body: ReadableStream<Uint8Array> | null,
  size: number,
  signal: AbortSignal,
): Promise<UploadResult> {
  const sftp = await openSftp(client)
  let closed = false
  const onClosed = (): void => {
    closed = true
  }
  sftp.on('end', onClosed)
  sftp.on('close', onClosed)
  const reader = (body ?? new Blob([]).stream()).getReader() as ReadableStreamDefaultReader<Uint8Array>
  // Wakes up a read that is waiting for a browser that sends nothing.
  const stop = (): void => void reader.cancel().catch(() => undefined)
  signal.addEventListener('abort', stop, { once: true })
  let prepared: Prepared | null = null
  try {
    prepared = await withDeadline(sftp, prepare(sftp, target))
    const written = await writeBody(sftp, prepared.handle, reader, signal)
    // A connection cut by the browser can look like a normal end.
    if (written !== size) throw new RemoteFileError('The upload was cut before the end', 400)
    await withDeadline(sftp, publish(sftp, prepared, target))
    return Object.freeze({ path: prepared.destination, size: written, replaced: prepared.mode !== null })
  } catch (error) {
    // Nothing more can be done if the whole connection is gone.
    if (prepared) await cleanUp(client, sftp, closed, prepared).catch(() => undefined)
    throw explain(error)
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    sftp.end()
  }
}
