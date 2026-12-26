/** API response contract, shared by every route. */
export interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
}

export type SshSessionStatus = 'connecting' | 'active' | 'suspended' | 'closed' | 'failed'

export interface User {
  readonly id: string
  readonly username: string
  readonly createdAt: string
  readonly lastLoginAt: string | null
}

/**
 * A host as the interface sees it. It comes from ~/.ssh/config, not from the
 * database: the application keeps no inventory of its own.
 */
export interface ConfiguredHost {
  readonly alias: string
  readonly hostname: string
  readonly user: string | null
  readonly port: number
  readonly identityFile: string | null
  /** Directives in the file that the application does not interpret. */
  readonly extra: Readonly<Record<string, string>>
  /** Whether the key given in IdentityFile exists and is readable. */
  readonly identityReadable: boolean
  /** Whether a fingerprint is already pinned for this host in known_hosts. */
  readonly known: boolean
}

export interface SshSession {
  readonly id: string
  readonly userId: string
  readonly hostAlias: string
  readonly hostname: string
  readonly hostUser: string | null
  readonly port: number
  readonly status: SshSessionStatus
  readonly clientIp: string | null
  readonly startedAt: string
  readonly lastActivityAt: string
  readonly endedAt: string | null
  readonly exitCode: number | null
  readonly closeReason: string | null
  /** Chosen by the user; null shows the host instead. */
  readonly name: string | null
  /** What the session is being used for, chosen by the user. */
  readonly description: string | null
  /** Pinned sessions are listed above the rest. */
  readonly pinned: boolean
}

export interface SessionSummary extends SshSession {
  readonly resumable: boolean
}

export type RemoteEntryType = 'directory' | 'file' | 'other'

export interface RemoteEntry {
  readonly name: string
  readonly type: RemoteEntryType
  readonly size: number
  readonly modifiedAt: string | null
}

export interface RemoteListing {
  /** Absolute path on the remote host. */
  readonly path: string
  /** The path is a file, so there is nothing to list: it can be downloaded. */
  readonly isFile: boolean
  readonly entries: readonly RemoteEntry[]
  /** The folder holds more entries than are sent. */
  readonly truncated: boolean
}

export type AuditAction =
  | 'user.login'
  | 'user.login.failed'
  | 'user.logout'
  | 'user.password.changed'
  | 'host.created'
  | 'host.updated'
  | 'host.renamed'
  | 'host.deleted'
  | 'credential.stored'
  | 'credential.deleted'
  | 'settings.updated'
  | 'history.cleared'
  | 'session.opened'
  | 'session.attached'
  | 'session.detached'
  | 'session.closed'
  | 'session.failed'
  | 'file.downloaded'
  | 'file.uploaded'
  | 'hostkey.pinned'
  | 'hostkey.mismatch'
  | 'hostkey.forgotten'

export interface AuditEntry {
  readonly id: number
  readonly userId: string | null
  readonly action: AuditAction
  readonly targetId: string | null
  readonly clientIp: string | null
  readonly detail: string | null
  readonly createdAt: string
}
