import { rmSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { createTestDb } from '#lib/db/client'
import { createUser, findUserWithHash } from '#lib/repos/users'
import { createAppSession, isSessionActive } from '#lib/auth/session'
import { changePassword } from '#lib/auth/change-password'
import { verifyPassword } from '#lib/crypto/password'
import { listRecent } from '#lib/repos/audit'
import { forgetKey, keyFor, rememberKey } from '#lib/vault/keyring'
import { openOrCreateVault, readVault, vaultPath } from '#lib/vault/store'
import { recallPassword, rememberPassword } from '#lib/vault/credentials'
import { unlockVault } from '#lib/vault/vault'
import { onSessionsRevoked } from '#lib/auth/revocation'
import type { User } from '#types'

const OLD = 'the-old-password-1'
const NEW = 'the-new-password-2'
const context = { clientIp: '127.0.0.1', userAgent: 'test' }

let db: DatabaseSync
let user: User

beforeEach(async () => {
  rmSync(vaultPath(), { force: true })
  db = createTestDb()
  user = await createUser(db, 'operator', OLD)
})

function signIn(): string {
  return createAppSession(db, user.id, context).sessionId
}

describe('changePassword', () => {
  it('changes the password hash', async () => {
    const current = signIn()
    await changePassword(db, user, current, { currentPassword: OLD, newPassword: NEW, clientIp: null })
    const stored = findUserWithHash(db, 'operator')
    expect(await verifyPassword(NEW, stored?.password_hash ?? '')).toBe(true)
    expect(await verifyPassword(OLD, stored?.password_hash ?? '')).toBe(false)
  })

  it('refuses a wrong current password and changes nothing', async () => {
    const current = signIn()
    await expect(
      changePassword(db, user, current, { currentPassword: 'wrong-password-x', newPassword: NEW, clientIp: null }),
    ).rejects.toMatchObject({ status: 403 })
    const stored = findUserWithHash(db, 'operator')
    expect(await verifyPassword(OLD, stored?.password_hash ?? '')).toBe(true)
  })

  it('refuses reusing the same password', async () => {
    const current = signIn()
    await expect(
      changePassword(db, user, current, { currentPassword: OLD, newPassword: OLD, clientIp: null }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('signs out every other device and wipes their vault keys, keeping this one', async () => {
    const current = signIn()
    const other = signIn()
    rememberKey(other, Buffer.alloc(32, 9))

    const result = await changePassword(db, user, current, {
      currentPassword: OLD,
      newPassword: NEW,
      clientIp: null,
    })
    expect(result.signedOut).toBe(1)
    expect(isSessionActive(db, current)).toBe(true)
    expect(isSessionActive(db, other)).toBe(false)
    expect(keyFor(other)).toBeNull()
  })

  it('re-encrypts the vault so stored passwords survive, and keeps it open here', async () => {
    const current = signIn()
    rememberKey(current, await openOrCreateVault(OLD))
    rememberPassword(current, 'nas', 'host-password')

    const result = await changePassword(db, user, current, {
      currentPassword: OLD,
      newPassword: NEW,
      clientIp: null,
    })
    expect(result.vault).toBe('rekeyed')
    expect(recallPassword(current, 'nas')).toBe('host-password')

    const vault = readVault()
    if (!vault) throw new Error('vault missing')
    await expect(unlockVault(vault, OLD)).rejects.toThrow()
    await expect(unlockVault(vault, NEW)).resolves.toBeInstanceOf(Buffer)
    forgetKey(current)
  })

  it('leaves alone a vault this password does not open', async () => {
    await openOrCreateVault('somebody-elses-password')
    const before = readVault()
    const current = signIn()
    const result = await changePassword(db, user, current, {
      currentPassword: OLD,
      newPassword: NEW,
      clientIp: null,
    })
    expect(result.vault).toBe('untouched')
    expect(readVault()).toEqual(before)
  })

  it('reports no vault when there is none', async () => {
    const current = signIn()
    const result = await changePassword(db, user, current, {
      currentPassword: OLD,
      newPassword: NEW,
      clientIp: null,
    })
    expect(result.vault).toBe('none')
  })

  it('announces the signed-out sessions, so their terminals close at once', async () => {
    const current = signIn()
    const other = signIn()
    const seen: string[][] = []
    const stop = onSessionsRevoked((ids) => seen.push([...ids]))
    await changePassword(db, user, current, { currentPassword: OLD, newPassword: NEW, clientIp: null })
    stop()
    expect(seen).toEqual([[other]])
  })

  it('runs concurrent changes one after the other: the second needs the new password', async () => {
    const current = signIn()
    const first = changePassword(db, user, current, { currentPassword: OLD, newPassword: NEW, clientIp: null })
    const second = changePassword(db, user, current, {
      currentPassword: OLD,
      newPassword: 'a-third-password-3',
      clientIp: null,
    })
    await expect(first).resolves.toBeDefined()
    await expect(second).rejects.toMatchObject({ status: 403 })
    const stored = findUserWithHash(db, 'operator')
    expect(await verifyPassword(NEW, stored?.password_hash ?? '')).toBe(true)
  })

  it('keeps the vault and the password in step when two changes race', async () => {
    const current = signIn()
    rememberKey(current, await openOrCreateVault(OLD))
    rememberPassword(current, 'nas', 'host-password')
    const results = await Promise.allSettled([
      changePassword(db, user, current, { currentPassword: OLD, newPassword: NEW, clientIp: null }),
      changePassword(db, user, current, { currentPassword: OLD, newPassword: 'a-third-password-3', clientIp: null }),
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    const vault = readVault()
    if (!vault) throw new Error('vault missing')
    await expect(unlockVault(vault, NEW)).resolves.toBeInstanceOf(Buffer)
    expect(recallPassword(current, 'nas')).toBe('host-password')
    forgetKey(current)
  })

  it('is recorded in the audit trail', async () => {
    const current = signIn()
    await changePassword(db, user, current, { currentPassword: OLD, newPassword: NEW, clientIp: '10.0.0.9' })
    const entry = listRecent(db, user.id).find((item) => item.action === 'user.password.changed')
    expect(entry?.clientIp).toBe('10.0.0.9')
  })
})
