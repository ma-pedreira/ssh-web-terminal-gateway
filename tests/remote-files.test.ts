import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { Client } from 'ssh2'
import { attachmentHeader, listRemote, MAX_ENTRIES, openRemoteDownload } from '#lib/ssh/remote-files'
import { formatSize, joinRemote, parentOf } from '@/client/remote-path.ts'
import { remotePathSchema } from '#lib/validation/schemas'

type Kind = 'dir' | 'file' | 'pipe' | 'link'
interface Node {
  readonly kind: Kind
  readonly data?: Buffer
  readonly to?: string
  /** Size announced, when it is not the real one. */
  readonly size?: number
  readonly denied?: boolean
}

const failure = (code: number) => Object.assign(new Error(`code ${code}`), { code })

function stats(node: Node) {
  return {
    size: node.size ?? node.data?.byteLength ?? 0,
    mtime: 1_700_000_000,
    isDirectory: () => node.kind === 'dir',
    isFile: () => node.kind === 'file',
    isSymbolicLink: () => node.kind === 'link',
  }
}

/** In-memory SFTP server. The real protocol is checked against sshd. */
class FakeSftp extends EventEmitter {
  ended = 0
  opened: string[] = []
  private readonly tree: Readonly<Record<string, Node>>
  private readonly maxRead: number

  constructor(tree: Readonly<Record<string, Node>>, maxRead = Infinity) {
    super()
    this.tree = tree
    this.maxRead = maxRead
  }

  private follow(path: string): Node | undefined {
    const node = this.tree[path]
    return node?.kind === 'link' ? this.tree[node.to ?? ''] : node
  }

  realpath(path: string, done: (e: unknown, p?: string) => void) {
    done(null, path === '.' ? '/home/me' : path.replace(/^\.\//, '/home/me/'))
  }
  stat(path: string, done: (e: unknown, s?: unknown) => void) {
    const node = this.follow(path)
    if (node) done(null, stats(node))
    else done(failure(2))
  }
  readdir(path: string, done: (e: unknown, l?: unknown) => void) {
    const prefix = path === '/' ? '/' : `${path}/`
    const names = Object.keys(this.tree)
      .filter((key) => key.startsWith(prefix) && key !== path)
      .map((key) => ({ filename: key.slice(prefix.length), attrs: stats(this.tree[key]!) }))
    done(null, names)
  }
  open(path: string, _flags: string, done: (e: unknown, h?: Buffer) => void) {
    this.opened.push(path)
    if (this.follow(path)?.denied) done(failure(3))
    else done(null, Buffer.from(path))
  }
  fstat(handle: Buffer, done: (e: unknown, s?: unknown) => void) {
    this.stat(handle.toString(), done)
  }
  read(handle: Buffer, into: Buffer, offset: number, length: number, position: number, done: (e: unknown, n?: number) => void) {
    const data = this.follow(handle.toString())!.data ?? Buffer.alloc(0)
    const part = data.subarray(position, position + Math.min(length, this.maxRead))
    part.copy(into, offset)
    setImmediate(() => done(null, part.byteLength))
  }
  end() {
    this.ended += 1
  }
}

const clientOf = (sftp: FakeSftp) =>
  ({ sftp: (done: (e: unknown, s: FakeSftp) => void) => done(undefined, sftp) }) as unknown as Client

const content = (size: number) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 31) % 251))
const bytesOf = async (body: ReadableStream<Uint8Array>) => Buffer.from(await new Response(body).arrayBuffer())

describe('listing a remote folder', () => {
  it('starts at home, puts folders first and follows links', async () => {
    const sftp = new FakeSftp({
      '/home/me': { kind: 'dir' },
      '/home/me/b.txt': { kind: 'file', data: content(5) },
      '/home/me/zeta': { kind: 'dir' },
      '/home/me/current': { kind: 'link', to: '/srv' },
      '/home/me/broken': { kind: 'link', to: '/nowhere' },
      '/srv': { kind: 'dir' },
    })
    const listing = await listRemote(clientOf(sftp), '')
    expect(listing).toMatchObject({ path: '/home/me', isFile: false, truncated: false })
    expect(listing.entries.map((e) => [e.name, e.type])).toEqual([
      ['current', 'directory'],
      ['zeta', 'directory'],
      ['b.txt', 'file'],
      ['broken', 'other'],
    ])
    expect(sftp.ended).toBe(1)
  })

  it('says when the path is a file, and understands ~', async () => {
    const sftp = new FakeSftp({ '/home/me/a': { kind: 'file', data: content(1) } })
    expect(await listRemote(clientOf(sftp), '~/a')).toMatchObject({ path: '/home/me/a', isFile: true })
  })

  it('drops names that would point to another folder', async () => {
    const sftp = new FakeSftp({ '/': { kind: 'dir' }, '/../etc/x': { kind: 'file' }, '/ok': { kind: 'file' } })
    expect((await listRemote(clientOf(sftp), '/')).entries.map((e) => e.name)).toEqual(['ok'])
  })

  it('caps huge folders', async () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => [`/d/${i}`, { kind: 'file' } as Node]),
    )
    const listing = await listRemote(clientOf(new FakeSftp({ '/d': { kind: 'dir' }, ...many })), '/d')
    expect(listing.entries).toHaveLength(MAX_ENTRIES)
    expect(listing.truncated).toBe(true)
  })

  it('explains a missing path and a host without SFTP', async () => {
    const sftp = new FakeSftp({})
    await expect(listRemote(clientOf(sftp), '/no')).rejects.toMatchObject({ status: 404 })
    expect(sftp.ended).toBe(1)
    const without = { sftp: (done: (e: Error) => void) => done(new Error('refused')) } as unknown as Client
    await expect(listRemote(without, '')).rejects.toMatchObject({ status: 502 })
  })

  it('gives up on a host that does not answer', async () => {
    vi.useFakeTimers()
    try {
      const silent = expect(listRemote({ sftp: () => undefined } as unknown as Client, '')).rejects.toMatchObject({
        status: 504,
      })
      const stuck = new FakeSftp({})
      stuck.realpath = () => undefined
      const hung = expect(listRemote(clientOf(stuck), '')).rejects.toMatchObject({ status: 504 })
      await vi.advanceTimersByTimeAsync(21_000)
      await Promise.all([silent, hung])
      expect(stuck.ended).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('downloading a remote file', () => {
  it.each([1, 32 * 1024, 256 * 1024, 700_001])('delivers %i bytes intact', async (size) => {
    const data = content(size)
    const sftp = new FakeSftp({ '/f': { kind: 'file', data } })
    const onEnd = vi.fn()
    const download = await openRemoteDownload(clientOf(sftp), '/f', onEnd)
    expect(download).toMatchObject({ name: 'f', size })
    expect((await bytesOf(download.body)).equals(data)).toBe(true)
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(sftp.ended).toBe(1)
  })

  it('survives a server that returns less than asked', async () => {
    const data = content(100_000)
    const sftp = new FakeSftp({ '/f': { kind: 'file', data } }, 5000)
    const download = await openRemoteDownload(clientOf(sftp), '/f', () => undefined)
    expect((await bytesOf(download.body)).equals(data)).toBe(true)
  })

  it('reads to the end when the host reports no size', async () => {
    const data = content(3000)
    const sftp = new FakeSftp({ '/proc/x': { kind: 'file', data, size: 0 } })
    const download = await openRemoteDownload(clientOf(sftp), '/proc/x', () => undefined)
    expect(download.size).toBeNull()
    expect((await bytesOf(download.body)).equals(data)).toBe(true)
  })

  it('sends no more than announced if the file grows, and fails if it shrinks', async () => {
    const grown = new FakeSftp({ '/f': { kind: 'file', data: content(500), size: 100 } })
    const first = await openRemoteDownload(clientOf(grown), '/f', () => undefined)
    expect((await bytesOf(first.body)).byteLength).toBe(100)

    const onEnd = vi.fn()
    const shrunk = new FakeSftp({ '/f': { kind: 'file', data: content(50), size: 100 } })
    const second = await openRemoteDownload(clientOf(shrunk), '/f', onEnd)
    await expect(bytesOf(second.body)).rejects.toThrow()
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('releases everything once when the browser cancels or it is aborted', async () => {
    const tree = { '/f': { kind: 'file', data: content(2_000_000) } } as const
    const cancelled = vi.fn()
    const one = await openRemoteDownload(clientOf(new FakeSftp(tree)), '/f', cancelled)
    const reader = one.body.getReader()
    await reader.read()
    await reader.cancel()
    one.abort('late')
    expect(cancelled).toHaveBeenCalledTimes(1)

    const aborted = vi.fn()
    const two = await openRemoteDownload(clientOf(new FakeSftp(tree)), '/f', aborted)
    two.abort('The session has ended')
    await expect(bytesOf(two.body)).rejects.toThrow('The session has ended')
    expect(aborted).toHaveBeenCalledTimes(1)
  })

  it('refuses folders and pipes without opening them, and explains a denial', async () => {
    const sftp = new FakeSftp({
      '/dir': { kind: 'dir' },
      '/pipe': { kind: 'pipe' },
      '/secret': { kind: 'file', denied: true },
    })
    const onEnd = vi.fn()
    await expect(openRemoteDownload(clientOf(sftp), '/dir', onEnd)).rejects.toMatchObject({ status: 422 })
    await expect(openRemoteDownload(clientOf(sftp), '/pipe', onEnd)).rejects.toMatchObject({ status: 422 })
    expect(sftp.opened).toEqual([])
    await expect(openRemoteDownload(clientOf(sftp), '/secret', onEnd)).rejects.toMatchObject({ status: 403 })
    expect(sftp.ended).toBe(3)
    expect(onEnd).not.toHaveBeenCalled()
  })
})

describe('names and paths', () => {
  it('cannot be used to split or forge the header', () => {
    const header = attachmentHeader('a"\r\nSet-Cookie: x\u202egpj.exe')
    expect(header).not.toMatch(/[\r\n\u202e]/)
    expect(header.match(/"/g)).toHaveLength(2)
    expect(attachmentHeader('\ud800x')).toContain('_x')
  })

  it('keeps accents for the browser', () => {
    expect(attachmentHeader("año (1)'s.txt")).toBe(
      `attachment; filename="a_o (1)'s.txt"; filename*=UTF-8''a%C3%B1o%20%281%29%27s.txt`,
    )
  })

  it('validates what the browser sends without trimming it', () => {
    expect(remotePathSchema.parse(' a ')).toBe(' a ')
    expect(remotePathSchema.safeParse('a\0b').success).toBe(false)
    expect(remotePathSchema.safeParse('x'.repeat(4097)).success).toBe(false)
  })

  it('moves around remote folders', () => {
    expect(joinRemote('/', 'etc')).toBe('/etc')
    expect(joinRemote('/etc', 'ssh')).toBe('/etc/ssh')
    expect([parentOf('/'), parentOf('/etc'), parentOf('/etc/ssh')]).toEqual([null, '/', '/etc'])
    expect([512, 1536, 20 * 1024 ** 2, 3 * 1024 ** 3].map(formatSize)).toEqual(['512 B', '1.5 KB', '20 MB', '3.0 GB'])
  })
})
