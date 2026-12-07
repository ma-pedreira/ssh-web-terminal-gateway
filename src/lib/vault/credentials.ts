import { logger } from '#lib/logger'
import { getSettings } from '#lib/settings/store'
import { keyFor } from '#lib/vault/keyring'
import { readVault, vaultExists, writeVault } from '#lib/vault/store'
import { listVaultAliases, openEntry, putEntry, removeEntry } from '#lib/vault/vault'

export type VaultState = 'disabled' | 'locked' | 'open'

/**
 * `locked` means a vault exists but this session does not hold its key: that
 * happens after a server restart, because the key only lives in memory.
 */
export function vaultState(sessionId: string): VaultState {
  if (!getSettings().vaultEnabled && !vaultExists()) return 'disabled'
  return keyFor(sessionId) ? 'open' : 'locked'
}

/** Aliases with a stored password. Aliases are not secret. */
export function storedAliases(): readonly string[] {
  const vault = readVault()
  return vault ? listVaultAliases(vault) : Object.freeze([])
}

/** Recovers a host's stored password, or null if there is none or the vault is locked. */
export function recallPassword(sessionId: string, alias: string): string | null {
  const key = keyFor(sessionId)
  const vault = readVault()
  if (!key || !vault) return null

  try {
    return openEntry(vault, key, alias)
  } catch (error) {
    logger.warn('Could not decrypt the stored password', {
      alias,
      error: (error as Error).message,
    })
    return null
  }
}

export class VaultLockedError extends Error {
  constructor() {
    super(
      'The credential vault is not open in this session. ' +
        'Sign in again to unlock it.',
    )
    this.name = 'VaultLockedError'
  }
}

export function rememberPassword(sessionId: string, alias: string, password: string): void {
  const key = keyFor(sessionId)
  const vault = readVault()
  if (!key || !vault) throw new VaultLockedError()

  writeVault(putEntry(vault, key, alias, password))
  logger.info('Password stored in the vault', { alias })
}

export function forgetPassword(alias: string): boolean {
  const vault = readVault()
  if (!vault || !listVaultAliases(vault).includes(alias)) return false

  writeVault(removeEntry(vault, alias))
  logger.info('Password removed from the vault', { alias })
  return true
}

export type PasswordRename = 'moved' | 'dropped' | 'none'

/**
 * Follows a host rename. Each entry is encrypted bound to its alias, so moving
 * it means decrypting and sealing it again, which needs the key. Without the
 * key the entry is removed: it could never be used under the new alias, and
 * the user is asked for the password on the next connection.
 */
export function renamePassword(sessionId: string, from: string, to: string): PasswordRename {
  const stored = readVault()
  if (!stored) return 'none'
  // A password left under the new alias belongs to a host that was deleted:
  // it must not be offered to the renamed one.
  const vault = listVaultAliases(stored).includes(to) ? removeEntry(stored, to) : stored
  if (!listVaultAliases(vault).includes(from)) {
    if (vault !== stored) writeVault(vault)
    return 'none'
  }

  const key = keyFor(sessionId)
  if (key) {
    try {
      const secret = openEntry(vault, key, from)
      if (secret !== null) {
        writeVault(removeEntry(putEntry(vault, key, to, secret), from))
        logger.info('Stored password moved to the new alias', { from, to })
        return 'moved'
      }
    } catch (error) {
      logger.warn('Could not decrypt the stored password to move it', {
        alias: from,
        error: (error as Error).message,
      })
    }
  }

  writeVault(removeEntry(vault, from))
  logger.info('Stored password removed: it could not be moved to the new alias', { from, to })
  return 'dropped'
}
