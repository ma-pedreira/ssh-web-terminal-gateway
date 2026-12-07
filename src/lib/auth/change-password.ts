import type { DatabaseSync } from 'node:sqlite'
import { confirmPassword } from '#lib/auth/reauth'
import { destroyOtherSessions } from '#lib/auth/session'
import { ApiError } from '#lib/api/respond'
import { setPassword } from '#lib/repos/users'
import { record } from '#lib/repos/audit'
import { logger } from '#lib/logger'
import { forgetKey, rememberKey } from '#lib/vault/keyring'
import { readVault, writeVault } from '#lib/vault/store'
import { rekeyVault, unlockVault, type Vault } from '#lib/vault/vault'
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

async function openWith(vault: Vault, password: string): Promise<Buffer | null> {
  try {
    return await unlockVault(vault, password)
  } catch {
    return null
  }
}

/**
 * Changes the sign-in password. The vault is encrypted with it, so it is
 * re-encrypted in the same step; otherwise every stored password would be
 * lost. Every other session is ended: whoever may have learnt the old
 * password loses the access it gave.
 */
export async function changePassword(
  db: DatabaseSync,
  user: User,
  sessionId: string,
  change: PasswordChange,
): Promise<PasswordChangeResult> {
  await confirmPassword(db, user, change.currentPassword)
  if (change.newPassword === change.currentPassword) {
    throw new ApiError('The new password must be different from the current one', 400)
  }

  const vault = readVault()
  const currentKey = vault ? await openWith(vault, change.currentPassword) : null
  const rekeyed = vault && currentKey ? await rekeyVault(vault, currentKey, change.newPassword) : null
  currentKey?.fill(0)

  // The vault is written before the hash. If saving the hash fails, the old
  // vault is put back, so the password and the vault never disagree.
  if (vault && rekeyed) writeVault(rekeyed.vault)
  try {
    await setPassword(db, user.id, change.newPassword)
  } catch (error) {
    if (vault && rekeyed) writeVault(vault)
    throw error
  }

  if (rekeyed) {
    forgetKey(sessionId)
    rememberKey(sessionId, rekeyed.key)
  }

  const others = destroyOtherSessions(db, user.id, sessionId)
  for (const id of others) forgetKey(id)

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
}
