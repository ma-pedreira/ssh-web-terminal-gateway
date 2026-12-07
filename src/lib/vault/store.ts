import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { logger } from '#lib/logger'
import { fileMode } from '#lib/platform'
import { getSettings } from '#lib/settings/store'
import {
  createVault,
  parseVault,
  serializeVault,
  unlockVault,
  type Vault,
} from '#lib/vault/vault'

export function vaultPath(): string {
  return getSettings().vaultPath
}

export function vaultExists(): boolean {
  return existsSync(vaultPath())
}

export function readVault(): Vault | null {
  const path = vaultPath()
  if (!existsSync(path)) return null
  return parseVault(readFileSync(path, 'utf8'))
}

/**
 * Written to a temporary file and renamed over the old one, so a crash or a
 * full disk never leaves half a vault. If the rename is refused (the vault
 * arrives as a single-file bind mount, where the inode must stay), it falls
 * back to writing in place.
 */
export function writeVault(vault: Vault): void {
  const path = vaultPath()
  const text = serializeVault(vault)
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text, { mode: fileMode(0o600) })
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    logger.warn('Could not replace the vault atomically; writing it in place', {
      error: (error as Error).message,
    })
    writeFileSync(path, text, { mode: fileMode(0o600) })
  }
}

/**
 * Opens the vault with the sign-in password, creating it if it did not exist.
 * Returns the key, which must only live in memory for the session.
 */
export async function openOrCreateVault(password: string): Promise<Buffer> {
  const existing = readVault()
  if (existing) return unlockVault(existing, password)

  const vault = await createVault(password)
  writeVault(vault)
  logger.info('Credential vault created', { path: vaultPath() })
  return unlockVault(vault, password)
}
