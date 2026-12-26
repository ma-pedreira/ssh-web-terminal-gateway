import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Client } from 'ssh2'
import { openRemoteArchive } from '#lib/ssh/remote-archive'

type Done = (error?: unknown, value?: unknown) => void

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'archive-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Channel driven by hand. */
class FakeChannel extends PassThrough {
  stderr = new PassThrough()
  received = ''
  closed_ = 0
  override end(text?: unknown): this {
    this.received += String(text ?? '')
    return this
  }
  close() {
    this.closed_ += 1
  }
  finish(code: number | null) {
    super.end()
    this.stderr.end()
    if (code !== null) this.emit('exit', code)
  }
}

const sftp = (directory = true) => ({
  on: () => undefined,
  end: () => undefined,
  realpath: (path: string, done: Done) => done(null, path),
  stat: (_path: string, done: Done) => done(null, { isDirectory: () => directory }),
})
const clientWith = (exec: (command: string, done: Done) => void, directory = true) =>
  ({ sftp: (done: Done) => done(undefined, sftp(directory)), exec }) as unknown as Client

const driven = () => {
  const channel = new FakeChannel()
  return { channel, client: clientWith((_command, done) => done(undefined, channel)) }
}
const bytes = async (body: ReadableStream<Uint8Array>) => Buffer.from(await new Response(body).arrayBuffer())

/** Runs the real command in a local shell, as sshd would. */
const local = (greeting = '', env: NodeJS.ProcessEnv = process.env) =>
  clientWith((command, done) => {
    const child = spawn('/bin/sh', ['-c', greeting + command], { env })
    const channel = Object.assign(child.stdout, {
      stderr: child.stderr,
      end: (text: string) => child.stdin.end(text),
      close: () => child.kill(),
    })
    child.stdin.on('error', () => undefined)
    child.on('exit', (code) => channel.emit('exit', code))
    done(undefined, channel)
  })

const listArchive = (archive: Buffer): Promise<string[]> =>
  new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-tzf', '-', '--quoting-style=literal'])
    let output = ''
    tar.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
    tar.on('close', (code) => (code === 0 ? resolve(output.trim().split('\n').sort()) : reject(new Error(output))))
    tar.stdin.end(archive)
  })

describe.skipIf(process.platform === 'win32')('packing a folder with the real command', () => {
  it.each([
    'plain',
    '-rf',
    "it's $(touch PWNED) `touch PWNED` \"; touch PWNED; '",
    "a\\'; touch PWNED; #",
    ' spaces and ñ ',
  ])('takes the name %j literally', async (name) => {
    mkdirSync(join(root, name))
    writeFileSync(join(root, name, '.hidden'), 'x')
    const onEnd = vi.fn()
    const archive = await openRemoteArchive(local(), join(root, name), onEnd)
    expect(archive).toMatchObject({ name: `${name}.tar.gz`, size: null })
    expect(await listArchive(await bytes(archive.body))).toEqual([`./${name}/`, `./${name}/.hidden`])
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(null)
    expect(existsSync(join(root, 'PWNED')) || existsSync('PWNED')).toBe(false)
  })

  it('drops the greeting some shells print', async () => {
    mkdirSync(join(root, 'greeted'))
    const archive = await openRemoteArchive(local('echo Welcome; '), join(root, 'greeted'), () => undefined)
    expect(await listArchive(await bytes(archive.body))).toEqual(['./greeted/'])
  })

  it.skipIf(process.getuid?.() === 0)('sends the rest and says what could not be read', async () => {
    mkdirSync(join(root, 'mixed'))
    writeFileSync(join(root, 'mixed', 'good'), 'x')
    writeFileSync(join(root, 'mixed', 'secret'), 'x')
    chmodSync(join(root, 'mixed', 'secret'), 0)
    const onEnd = vi.fn()
    const archive = await openRemoteArchive(local(), join(root, 'mixed'), onEnd)
    expect(await listArchive(await bytes(archive.body))).toContain('./mixed/good')
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onEnd.mock.calls[0]?.[0]).toMatch(/^mixed\.tar\.gz may be incomplete: 1 item was not.*secret/)
  })

  it('explains a missing folder and a host without tar', async () => {
    await expect(openRemoteArchive(local(), join(root, 'no'), () => undefined)).rejects.toMatchObject({ status: 403 })
    mkdirSync(join(root, 'bare'))
    // Only sh is reachable.
    const bin = mkdtempSync(join(root, 'bin-'))
    writeFileSync(join(bin, 'sh'), '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o755 })
    await expect(openRemoteArchive(local('', { ...process.env, PATH: bin }), join(root, 'bare'), () => undefined)).rejects.toMatchObject(
      { status: 422, message: expect.stringContaining('no tar') },
    )
  })
})

describe('when things go wrong', () => {
  it('refuses files, the whole disk and line breaks without running anything', async () => {
    const exec = vi.fn()
    for (const [path, directory] of [['/a', false], ['/', true], ['/a\nb', true]] as const) {
      await expect(openRemoteArchive(clientWith(exec, directory), path, () => undefined)).rejects.toMatchObject({
        status: 422,
      })
    }
    expect(exec).not.toHaveBeenCalled()
  })

  it('explains a host that refuses commands or has no Unix shell', async () => {
    const refused = clientWith((_command, done) => done(new Error('no')))
    await expect(openRemoteArchive(refused, '/a', () => undefined)).rejects.toMatchObject({ status: 502 })
    const { channel, client } = driven()
    setTimeout(() => channel.finish(1), 5)
    await expect(openRemoteArchive(client, '/a', () => undefined)).rejects.toMatchObject({ status: 422 })
    expect(channel.closed_).toBe(1)
  })

  it('fails the download if the host dies halfway', async () => {
    const { channel, client } = driven()
    channel.write('ssh-web-archive-ready\nhalf')
    const onEnd = vi.fn()
    const archive = await openRemoteArchive(client, '/srv/data', onEnd)
    expect(channel.received).toBe('/srv/\ndata\n')
    setTimeout(() => channel.finish(null), 5)
    await expect(bytes(archive.body)).rejects.toThrow()
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('stops tar when the browser cancels or the session ends', async () => {
    for (const stop of ['cancel', 'abort'] as const) {
      const { channel, client } = driven()
      channel.write('ssh-web-archive-ready\nsome')
      const onEnd = vi.fn()
      const archive = await openRemoteArchive(client, '/a', onEnd)
      if (stop === 'cancel') await archive.body.cancel()
      else archive.abort('ended')
      expect(channel.closed_).toBe(1)
      expect(onEnd).toHaveBeenCalledExactlyOnceWith(null)
    }
  })

  it('gives up on a host that does not answer', async () => {
    vi.useFakeTimers()
    try {
      const { channel, client } = driven()
      const result = expect(openRemoteArchive(client, '/a', () => undefined)).rejects.toMatchObject({ status: 504 })
      await vi.advanceTimersByTimeAsync(21_000)
      await result
      expect(channel.closed_).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
