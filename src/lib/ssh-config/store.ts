import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { getSettings } from '#lib/settings/store'
import { logger } from '#lib/logger'
import { fileMode } from '#lib/platform'
import { configPath, knownHostsPath } from '#lib/ssh-config/paths'
import {
  ownDirectives,
  parseConfig,
  resolveAll,
  resolveHost,
  type OwnDirectives,
} from '#lib/ssh-config/parser'
import { removeHost, renameHost, upsertHost, type HostEntry } from '#lib/ssh-config/writer'
import {
  appendHostKey,
  hasKnownHostEntry,
  pinnedHostKeyAlgorithms,
  removeHostEntries,
  verifyAgainstKnownHosts,
  type KnownHostsVerdict,
} from '#lib/ssh/known-hosts-file'
import type { ResolvedHost } from '#lib/ssh-config/types'

function readOrEmpty(path: string): string {
  if (!existsSync(path)) return ''
  return readFileSync(path, 'utf8')
}

/**
 * Writes in place, without renaming.
 * These files often arrive as a single-file bind mount, and replacing the
 * inode would break that mount.
 */
function writeInPlace(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode: fileMode(0o600) })
}

export function readSshConfig(): string {
  return readOrEmpty(configPath(getSettings().sshDir))
}

/** Connectable hosts declared in the configuration file. */
export function listConfiguredHosts(): readonly ResolvedHost[] {
  return resolveAll(parseConfig(readSshConfig()))
}

export function findConfiguredHost(alias: string): ResolvedHost | null {
  return resolveHost(parseConfig(readSshConfig()), alias)
}

/**
 * What the block itself declares, without inheritance. This is the correct
 * basis for an edit: writing the inherited values too would disconnect the
 * host from the wildcard block it was taking them from.
 */
export function readHostOwnValues(alias: string): OwnDirectives | null {
  return ownDirectives(parseConfig(readSshConfig()), alias)
}

export function saveHost(entry: HostEntry): void {
  const path = configPath(getSettings().sshDir)
  writeInPlace(path, upsertHost(readOrEmpty(path), entry))
  logger.info('Host saved to the SSH configuration', { alias: entry.alias })
}

/**
 * Saves the edit of a host, renaming its block first if the alias changed.
 * Both changes are computed in memory and written together: if either one is
 * refused, the file is left exactly as it was.
 */
export function updateConfiguredHost(original: string, entry: HostEntry): void {
  const path = configPath(getSettings().sshDir)
  const before = readOrEmpty(path)
  const renamed = entry.alias === original ? before : renameHost(before, original, entry.alias)
  writeInPlace(path, upsertHost(renamed, entry))
  logger.info('Host saved to the SSH configuration', { alias: entry.alias, from: original })
}

export function deleteHost(alias: string): boolean {
  const path = configPath(getSettings().sshDir)
  const before = readOrEmpty(path)
  const after = removeHost(before, alias)
  if (after === before) return false

  writeInPlace(path, after)
  logger.info('Host removed from the SSH configuration', { alias })
  return true
}

export function verifyKnownHost(hostname: string, port: number, key: Buffer): KnownHostsVerdict {
  const path = knownHostsPath(getSettings().sshDir)
  return verifyAgainstKnownHosts(readOrEmpty(path), hostname, port, key)
}

/** Host key algorithms to request from a host that is already pinned. */
export function knownHostKeyAlgorithms(hostname: string, port: number): readonly string[] {
  return pinnedHostKeyAlgorithms(readOrEmpty(knownHostsPath(getSettings().sshDir)), hostname, port)
}

/** Whether a fingerprint is already pinned for this host, of any key type. */
export function hasKnownHost(hostname: string, port: number): boolean {
  return hasKnownHostEntry(readOrEmpty(knownHostsPath(getSettings().sshDir)), hostname, port)
}

/** Pins a new key, just as ssh does on first use. */
export function trustHostKey(hostname: string, port: number, key: Buffer): void {
  const path = knownHostsPath(getSettings().sshDir)
  writeInPlace(path, appendHostKey(readOrEmpty(path), hostname, port, key))
  logger.info('Server key pinned in known_hosts', { hostname, port })
}

/** Forgets every entry for a host so a new first use is allowed. */
export function forgetKnownHost(hostname: string, port: number): number {
  const path = knownHostsPath(getSettings().sshDir)
  const result = removeHostEntries(readOrEmpty(path), hostname, port)
  if (result.removed > 0) writeInPlace(path, result.text)
  return result.removed
}
