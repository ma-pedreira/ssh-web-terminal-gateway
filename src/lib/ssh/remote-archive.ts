import type { Client, ClientChannel, Stats } from 'ssh2'
import {
  baseName,
  call,
  openSftp,
  RemoteFileError,
  toSftpPath,
  translate,
  withDeadline,
  type RemoteDownload,
} from '#lib/ssh/remote-files'

/**
 * Downloads a remote folder as .tar.gz, packed by the host's own tar while it
 * is being sent: nothing is written on the host nor on this server.
 */

/**
 * The shell of some accounts prints a greeting even for single commands.
 * Everything before this mark is dropped, and its arrival means that the
 * folder can be entered and tar exists.
 */
const READY = 'ssh-web-archive-ready\n'

/**
 * Constant on purpose. Folder names may hold quotes, `$(...)` or anything
 * else, and each shell quotes differently: the path travels through standard
 * input, where nothing interprets it, and never in the command.
 * `./` keeps a name starting with a dash from being taken as an option.
 */
const COMMAND =
  `sh -c 'IFS= read -r p && IFS= read -r n && cd "$p" && test -r "./$n" && test -x "./$n" || exit 91; ` +
  `command -v tar >/dev/null && command -v gzip >/dev/null || exit 92; ` +
  `echo ${READY.trim()}; exec tar -czf - "./$n"'`

const NO_ACCESS = 91
const NO_TAR = 92
const START_TIMEOUT_MS = 20_000
/** Between the last byte and the exit code. */
const EXIT_TIMEOUT_MS = 10_000
const MAX_GREETING_BYTES = 64 * 1024
const MAX_EXAMPLES = 3

interface FolderLocation {
  readonly path: string
  readonly parent: string
  readonly name: string
}

async function locate(client: Client, requested: string): Promise<FolderLocation> {
  const sftp = await openSftp(client)
  try {
    const path = await withDeadline(
      sftp,
      (async () => {
        const real = await call<string>((done) => sftp.realpath(toSftpPath(requested), done))
        const stats = await call<Stats>((done) => sftp.stat(real, done))
        if (!stats.isDirectory()) throw new RemoteFileError('That is not a folder', 422)
        return real
      })(),
    )
    const name = baseName(path)
    if (name === '') throw new RemoteFileError('The whole disk cannot be downloaded: choose a folder', 422)
    // The path is sent as a line.
    if (/[\r\n]/.test(path)) {
      throw new RemoteFileError('A folder with a line break in its path cannot be downloaded', 422)
    }
    return { path, name, parent: path.slice(0, path.length - name.length) }
  } catch (error) {
    throw translate(error)
  } finally {
    sftp.end()
  }
}

/** What tar said it could not read, without keeping all of it. */
class Complaints {
  count = 0
  readonly examples: string[] = []
  private rest = ''

  add(chunk: Buffer): void {
    const lines = (this.rest + chunk.toString('utf8')).split('\n')
    this.rest = (lines.pop() ?? '').slice(-4096)
    for (const line of lines) {
      // Lines about an entry name it; the rest are summaries of tar itself.
      if (!line.includes('./')) continue
      this.count += 1
      if (this.examples.length < MAX_EXAMPLES) {
        this.examples.push(line.replace(/^tar: /, '').replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 200))
      }
    }
  }
}

function warningFor(name: string, complaints: Complaints): string {
  const what =
    complaints.count === 0
      ? 'tar reported a problem'
      : `${complaints.count} ${complaints.count === 1 ? 'item was' : 'items were'} not read properly`
  const examples = complaints.examples.length > 0 ? ` For example: ${complaints.examples.join(' | ')}` : ''
  return `${name}.tar.gz may be incomplete: ${what}.${examples}`
}

function openChannel(client: Client): Promise<ClientChannel> {
  return call<ClientChannel>((done) => client.exec(COMMAND, done)).catch(() => {
    throw new RemoteFileError('This host does not allow running tar, so folders cannot be downloaded', 502)
  })
}

/**
 * Reads the channel on demand. Data left unread stops the host, so a slow
 * browser slows tar down instead of filling this server's memory.
 */
function nextData(channel: ClientChannel): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const attempt = (): void => {
      const chunk = channel.read() as Buffer | null
      if (chunk === null && !channel.readableEnded && !channel.destroyed) return
      channel.off('readable', attempt)
      channel.off('end', attempt)
      channel.off('close', attempt)
      resolve(chunk)
    }
    channel.on('readable', attempt)
    channel.on('end', attempt)
    channel.on('close', attempt)
    attempt()
  })
}

function within<T>(work: Promise<T>, ms: number, late: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(late())
      } catch (error) {
        reject(error as Error)
      }
    }, ms)
  })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

/** Waits for the mark. Returns what came after it, or null if it never did. */
async function awaitReady(channel: ClientChannel): Promise<Buffer | null> {
  let seen: Buffer = Buffer.alloc(0)
  for (;;) {
    const chunk = await nextData(channel)
    if (chunk === null) return null
    seen = Buffer.concat([seen, chunk])
    const at = seen.indexOf(READY)
    if (at !== -1) return seen.subarray(at + READY.length)
    if (seen.byteLength > MAX_GREETING_BYTES) return null
  }
}

/**
 * Starts packing a folder. `onEnd` runs exactly once when the transfer
 * finishes, fails or is cancelled, with a warning if the archive was sent but
 * something was left out. It does not run if this throws.
 */
export async function openRemoteArchive(
  client: Client,
  requested: string,
  onEnd: (warning: string | null) => void,
): Promise<RemoteDownload> {
  const folder = await locate(client, requested)
  const channel = await within(openChannel(client), START_TIMEOUT_MS, () => {
    throw new RemoteFileError('The host did not answer in time', 504)
  })

  const complaints = new Complaints()
  channel.on('error', () => undefined)
  channel.stderr.on('data', (chunk: Buffer) => complaints.add(chunk))
  const exit = new Promise<number | null>((resolve) => {
    channel.once('exit', (code: number | null) => resolve(code))
    // Closed with no exit code: the connection was lost or tar was killed.
    channel.once('close', () => resolve(null))
  })
  channel.end(`${folder.parent}\n${folder.name}\n`)

  let pending: Buffer
  try {
    const first = await within(awaitReady(channel), START_TIMEOUT_MS, () => {
      throw new RemoteFileError('The host did not answer in time', 504)
    })
    if (first === null) {
      const code = await within(exit, EXIT_TIMEOUT_MS, () => null)
      if (code === NO_ACCESS) {
        throw new RemoteFileError('The remote user has no permission to read that folder', 403)
      }
      if (code === NO_TAR) throw new RemoteFileError('This host has no tar and gzip to pack the folder', 422)
      throw new RemoteFileError('This host cannot pack folders: it needs a Unix shell with tar', 422)
    }
    pending = first
  } catch (error) {
    channel.close()
    throw error
  }

  let ended = false
  let abort: (reason: string) => void = () => undefined
  const finish = (warning: string | null): void => {
    if (ended) return
    ended = true
    // Closing the channel ends tar if it was still running.
    channel.close()
    onEnd(warning)
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = (reason) => {
        if (ended) return
        controller.error(new Error(reason))
        finish(null)
      }
    },
    async pull(controller) {
      const chunk = pending.byteLength > 0 ? pending : await nextData(channel)
      pending = Buffer.alloc(0)
      if (ended) return
      if (chunk !== null) {
        controller.enqueue(chunk)
        return
      }
      const code = await within(exit, EXIT_TIMEOUT_MS, () => null)
      if (ended) return
      if (code === null) {
        // Cut halfway: an error, so that the browser does not present half an
        // archive as complete.
        abort('The host stopped packing the folder')
        return
      }
      controller.close()
      // tar goes on past what it cannot read and says so at the end.
      finish(code === 0 ? null : warningFor(folder.name, complaints))
    },
    cancel: () => finish(null),
  })

  return {
    path: folder.path,
    name: `${folder.name}.tar.gz`,
    size: null,
    body,
    abort: (reason) => abort(reason),
  }
}
