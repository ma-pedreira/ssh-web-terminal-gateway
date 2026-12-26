import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Client } from 'ssh2'
import { checkRemoteUpload, uploadRemote } from '#lib/ssh/remote-upload'
import { disableServerTimeout, isUpload, limitArrival } from '#lib/api/request-deadline'
import { uploadQuerySchema } from '#lib/validation/schemas'

interface Entry {
  data: Buffer
  mode: number
  dir?: boolean
  link?: string
}
type Done = (error?: unknown, value?: unknown) => void
const failure = (code: number) => Object.assign(new Error(`code ${code}`), { code })

/** In-memory SFTP server that can be written to. sshd covers the protocol. */
class FakeSftp extends EventEmitter {
  files = new Map<string, Entry>()
  posixRename = true
  denied = false
  failWriteAt = Infinity
  ended = 0

  put(path: string, text: string, mode = 0o644) {
    this.files.set(path, { data: Buffer.from(text), mode })
  }
  private real(path: string): string {
    return this.files.get(path)?.link ?? path
  }
  realpath(path: string, done: Done) {
    done(null, path === '.' ? '/home' : this.real(path))
  }
  lstat(path: string, done: Done) {
    const entry = this.files.get(path)
    if (!entry) return done(failure(2))
    done(null, { mode: entry.mode, isDirectory: () => entry.dir === true, isFile: () => !entry.dir })
  }
  stat(path: string, done: Done) {
    this.lstat(this.real(path), done)
  }
  open(path: string, flags: string, mode: number | Done, done?: Done) {
    const finish = (done ?? mode) as Done
    expect(flags).toBe('wx')
    if (this.denied) return finish(failure(3))
    this.files.set(path, { data: Buffer.alloc(0), mode: typeof mode === 'number' ? mode : 0o644 })
    finish(null, Buffer.from(path))
  }
  write(handle: Buffer, from: Buffer, offset: number, length: number, position: number, done: Done) {
    const part = Buffer.from(from.subarray(offset, offset + length))
    // Out of order on purpose: the position is what counts.
    setTimeout(() => {
      if (position >= this.failWriteAt) return done(failure(4))
      const entry = this.files.get(handle.toString())!
      const grown = Buffer.alloc(Math.max(entry.data.byteLength, position + length))
      entry.data.copy(grown)
      part.copy(grown, position)
      entry.data = grown
      done()
    }, Math.random() * 3)
  }
  fchmod(handle: Buffer, mode: number, done: Done) {
    this.files.get(handle.toString())!.mode = mode
    done()
  }
  close(_handle: Buffer, done: Done) {
    done()
  }
  unlink(path: string, done: Done) {
    done(this.files.delete(path) ? undefined : failure(2))
  }
  rename(from: string, to: string, done: Done) {
    if (this.files.has(to)) return done(failure(4))
    this.move(from, to)
    done()
  }
  ext_openssh_rename(from: string, to: string, done: Done) {
    if (!this.posixRename) throw new Error('Server does not support this extended request')
    this.move(from, to)
    done()
  }
  private move(from: string, to: string) {
    this.files.set(to, this.files.get(from)!)
    this.files.delete(from)
  }
  end() {
    this.ended += 1
  }
  names() {
    return [...this.files.keys()].filter((path) => !this.files.get(path)?.dir).sort()
  }
}

let sftp: FakeSftp
let client: Client
beforeEach(() => {
  sftp = new FakeSftp()
  sftp.files.set('/home', { data: Buffer.alloc(0), mode: 0o755, dir: true })
  client = { sftp: (done: Done) => done(undefined, sftp) } as unknown as Client
})

const target = (over: object = {}) => ({ folder: '', name: 'a.txt', overwrite: false, ...over })
const live = () => new AbortController().signal
const send = (data: Buffer, over: object = {}, size = data.byteLength) =>
  uploadRemote(client, target(over), new Blob([new Uint8Array(data)]).stream(), size, live())
const text = (path: string) => sftp.files.get(path)?.data.toString()

describe('uploading to the remote host', () => {
  it('writes the file whole and leaves no temporary one', async () => {
    const data = Buffer.from(Array.from({ length: 900_001 }, (_, i) => (i * 31) % 251))
    expect(await send(data)).toEqual({ path: '/home/a.txt', size: 900_001, replaced: false })
    expect(sftp.files.get('/home/a.txt')?.data.equals(data)).toBe(true)
    expect(sftp.names()).toEqual(['/home/a.txt'])
    expect(sftp.ended).toBe(1)
  })

  it('accepts an empty file, which arrives with no body', async () => {
    await uploadRemote(client, target(), null, 0, live())
    expect(text('/home/a.txt')).toBe('')
  })

  it('does not replace a file unless told to', async () => {
    sftp.put('/home/a.txt', 'old')
    await expect(send(Buffer.from('new'))).rejects.toMatchObject({ status: 409 })
    await expect(checkRemoteUpload(client, target())).rejects.toMatchObject({ status: 409 })
    expect(text('/home/a.txt')).toBe('old')
  })

  it.each([true, false])('replaces keeping the permissions (posix-rename: %s)', async (supported) => {
    sftp.posixRename = supported
    sftp.put('/home/a.txt', 'old', 0o100600)
    expect(await send(Buffer.from('new'), { overwrite: true })).toMatchObject({ replaced: true })
    expect(text('/home/a.txt')).toBe('new')
    expect(sftp.files.get('/home/a.txt')?.mode).toBe(0o600)
    expect(sftp.names()).toEqual(['/home/a.txt'])
  })

  it('replaces what a link points to, not the link', async () => {
    sftp.put('/srv/real', 'old')
    sftp.files.set('/home/a.txt', { data: Buffer.alloc(0), mode: 0o777, link: '/srv/real' })
    await send(Buffer.from('new'), { overwrite: true })
    expect(text('/srv/real')).toBe('new')
    expect(sftp.files.get('/home/a.txt')?.link).toBe('/srv/real')
  })

  it('respects a file that appears during the upload', async () => {
    const rename = sftp.rename.bind(sftp)
    sftp.rename = (from, to, done) => {
      sftp.put(to, 'someone else')
      rename(from, to, done)
    }
    await expect(send(Buffer.from('new'))).rejects.toMatchObject({ status: 409 })
    expect(text('/home/a.txt')).toBe('someone else')
    expect(sftp.names()).toEqual(['/home/a.txt'])
  })

  it.each([
    ['cut short', () => send(Buffer.from('half'), { overwrite: true }, 100), 400],
    ['the disk fills up', () => ((sftp.failWriteAt = 32_768), send(Buffer.alloc(2_000_000), { overwrite: true })), 502],
  ])('leaves the old file untouched when %s', async (_case, attempt, status) => {
    sftp.put('/home/a.txt', 'old')
    await expect(attempt()).rejects.toMatchObject({ status })
    expect(text('/home/a.txt')).toBe('old')
    expect(sftp.names()).toEqual(['/home/a.txt'])
  })

  it('removes the temporary file through a new channel if the host closes this one', async () => {
    const second = new FakeSftp()
    second.files = sftp.files
    const channels = [sftp, second]
    const flaky = { sftp: (done: Done) => done(undefined, channels.shift()) } as unknown as Client
    sftp.write = (_h, _b, _o, _l, _p, done) => {
      sftp.emit('close')
      done(new Error('No response from server'))
    }
    sftp.unlink = () => expect.unreachable()
    await expect(
      uploadRemote(flaky, target(), new Blob(['x']).stream(), 1, live()),
    ).rejects.toMatchObject({ status: 502 })
    expect(sftp.names()).toEqual([])
    expect(second.ended).toBe(1)
  })

  it('stops at once when the session ends, even if the browser is silent', async () => {
    const abort = new AbortController()
    const silent = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(10)) })
    const pending = uploadRemote(client, target(), silent, 100, abort.signal)
    setTimeout(() => abort.abort(new Error('ended')), 20)
    await expect(pending).rejects.toThrow('ended')
    expect(sftp.names()).toEqual([])
  })

  it('gives up on a browser that stops sending', async () => {
    vi.useFakeTimers()
    try {
      const silent = new ReadableStream<Uint8Array>()
      const result = expect(uploadRemote(client, target(), silent, 100, live())).rejects.toMatchObject({ status: 408 })
      await vi.advanceTimersByTimeAsync(61_000)
      await result
      expect(sftp.names()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a missing folder, a file as folder, a folder as file and no permission', async () => {
    sftp.put('/home/file', 'x')
    sftp.files.set('/home/a.txt', { data: Buffer.alloc(0), mode: 0o755, dir: true })
    const check = (over: object) => checkRemoteUpload(client, target(over))
    await expect(check({ folder: '/no' })).rejects.toMatchObject({ status: 404 })
    await expect(check({ folder: '/home/file' })).rejects.toMatchObject({ status: 422 })
    await expect(check({ overwrite: true })).rejects.toMatchObject({ status: 422 })
    sftp.denied = true
    await expect(check({ name: 'b' })).rejects.toMatchObject({ status: 403 })
  })

  it('checks without leaving anything behind', async () => {
    await checkRemoteUpload(client, target())
    expect(sftp.names()).toEqual([])
  })
})

describe('what the browser may ask for', () => {
  it.each(['', '.', '..', 'a/b', '../x', 'a\\b', 'a\nb', 'a\0', 'ñ'.repeat(128)])('refuses the name %j', (name) => {
    expect(uploadQuerySchema.safeParse({ name }).success).toBe(false)
  })

  it('does not overwrite by default', () => {
    expect(uploadQuerySchema.parse({ name: ' año (1).txt' })).toEqual({
      path: '', name: ' año (1).txt', overwrite: '0', check: '0',
    })
  })
})

describe('time allowed for a request to arrive', () => {
  const visit = (method: string, url: string) => {
    const request = Object.assign(new EventEmitter(), { method, url, complete: false, socket: { destroy: vi.fn() } })
    const response = new EventEmitter()
    limitArrival(request as never, response as never)
    return { request, response }
  }

  it('is five minutes for everything except uploads', () => {
    vi.useFakeTimers()
    try {
      const login = visit('POST', '/api/auth/login')
      const done = visit('POST', '/api/auth/login')
      done.request.complete = true
      const upload = visit('POST', '/api/sessions/abc/files/upload?name=x')
      vi.advanceTimersByTime(301_000)
      expect(login.request.socket.destroy).toHaveBeenCalled()
      expect(done.request.socket.destroy).not.toHaveBeenCalled()
      expect(upload.request.socket.destroy).not.toHaveBeenCalled()
      // Refused, and the client keeps sending: not for ever.
      upload.response.emit('finish')
      vi.advanceTimersByTime(31_000)
      expect(upload.request.socket.destroy).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('only exempts the exact upload route', () => {
    expect(isUpload('POST', '/api/sessions/a/files/upload')).toBe(true)
    expect(isUpload('GET', '/api/sessions/a/files/upload')).toBe(false)
    expect(isUpload('POST', '/api/auth/login?/api/sessions/a/files/upload')).toBe(false)
    const server = { requestTimeout: 1 }
    disableServerTimeout(server as never)
    expect(server.requestTimeout).toBe(0)
  })
})
