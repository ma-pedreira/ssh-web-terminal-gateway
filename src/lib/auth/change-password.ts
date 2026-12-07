import type { DatabaseSync } from 'node:sqlite'
import { confirmPassword } from '#lib/auth/reauth'
import { destroyOtherSessions } from '#lib/auth/session'
import { announceRevoked } from '#lib/auth/revocation'
import { ApiError } from '#lib/api/respond'
import { hashPassword } from '#lib/crypto/password'
import { setPasswordHash } from '#lib/repos/users'
import { record } from '#lib/repos/audit'
import { logger } from '#lib/logger'
import { forgetKey, rememberKey } from '#lib/vault/keyring'
import { readVault, writeVault } from '#lib/vault/store'
import { rekeyVault, serializeVault, unlockVault, type Vault } from '#lib/vault/vault'
import type { User } from '#types'

export interface PasswordChange {
  readonly currentPassword: string
  readonly newPassword: string
  readonly clientIp: string | null
}

export interface PasswordChangeResult {
  /** rekeyed: re-encrypted with the new password; untouched: this password never opened it. */
  readonly vault: 'rekeyed' | 'untouched' | 'none'
  /** Other devices that were signed out. */
  readonly signedOut: number
}

// One change at a time in the whole process. Two at once would both pass the
// check of the old password and could leave the vault sealed with one new
// password and the account with the other. Shared through globalThis like
// the keyring, in case the module is loaded twice.
interface Queue {
  tail: Promise<unknown>
}
const queueKey = Symbol.for('ssh-web.password-change-queue')
const queues = globalThis as unknown as Record<symbol, Queue | undefined>
const queue: Queue = queues[queueKey] ?? { tail: Promise.resolve() }
queues[queueKey] = queue

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.tail.then(task, task)
  queue.tail = run.catch(() => undefined)
  return run
}

async function openWith(vault: Vault, password: string): Promise<Buffer | null> {
  try {
    return await unlockVault(vault, password)
  } catch {
    return null
  }
}

const sameVault = (a: Vault | null, b: Vault | null): boolean =>
  (a === null ? '' : serializeVault(a)) === (b === null ? '' : serializeVault(b))

/**
 * Changes the sign-in password. The vault is encrypted with it, so it is
 * re-encrypted in the same step; otherwise every stored password would be
 * lost. Every other session is ended: whoever may have learnt the old
 * password loses the access it gave.
 *
 * All the slow work (key derivation, hashing) happens first. The writes come
 * at the end with no await between them, so nothing else can run in the
 * middle and the vault and the password always change together.
 */
export function changePassword(
  db: DatabaseSync,
  user: User,
  sessionId: string,
  change: PasswordChange,
): Promise<PasswordChangeResult> {
  return serialized(async () => {
    await confirmPassword(db, user, change.currentPassword)
    if (change.newPassword === change.currentPassword) {
      throw new ApiError('The new password must be different from the current one', 400)
    }

    const vault = readVault()
    const currentKey = vault ? await openWith(vault, change.currentPassword) : null
    const rekeyed =
      vault && currentKey ? await rekeyVault(vault, currentKey, change.newPassword) : null
    currentKey?.fill(0)
    const passwordHash = await hashPassword(change.newPassword)

    // From here on, synchronous. A password stored or forgotten while the
    // keys were being derived would be lost by writing the old snapshot.
    if (!sameVault(readVault(), vault)) {
      throw new ApiError('The stored passwords changed meanwhile. Try again.', 409)
    }

    if (vault && rekeyed) writeVault(rekeyed.vault)
    try {
      setPasswordHash(db, user.id, passwordHash)
    } catch (error) {
      if (vault && rekeyed) {
        try {
          writeVault(vault)
        } catch (restore) {
          logger.error('Could not restore the vault after a failed password change', {
            error: (restore as Error).message,
          })
        }
      }
      throw error
    }

    if (rekeyed) {
      forgetKey(sessionId)
      rememberKey(sessionId, rekeyed.key)
    }

    const others = destroyOtherSessions(db, user.id, sessionId)
    for (const id of others) forgetKey(id)
    announceRevoked(others)

    record(db, {
      userId: user.id,
      action: 'user.password.changed',
      clientIp: change.clientIp,
      detail: `${others.length} other sessions signed out${rekeyed ? ', vault re-encrypted' : ''}`,
    })
    logger.info('Sign-in password changed', { userId: user.id, signedOut: others.length })

    return Object.freeze({
      vault: rekeyed ? 'rekeyed' : vault ? 'untouched' : 'none',
      signedOut: others.length,
    })
  })
}
