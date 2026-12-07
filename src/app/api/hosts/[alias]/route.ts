import { findHost } from '#lib/ssh-config/inventory'
import {
  deleteHost,
  findConfiguredHost,
  readHostOwnValues,
  updateConfiguredHost,
} from '#lib/ssh-config/store'
import { record } from '#lib/repos/audit'
import { ApiError, ok } from '#lib/api/respond'
import { jsonBody, route } from '#lib/api/route'
import { requireUser } from '#lib/api/guard'
import { aliasSchema, hostUpdateSchema } from '#lib/validation/schemas'
import { logger } from '#lib/logger'
import {
  forgetPassword,
  renamePassword,
  storedAliases,
  vaultState,
  type PasswordRename,
} from '#lib/vault/credentials'

interface Params {
  readonly params: Promise<{ readonly alias: string }>
}

/** 423: the user must confirm before a stored password is discarded. */
const LOCKED = 423

export const GET = route<Params>(async (request, { params }) => {
  requireUser(request)
  const alias = aliasSchema.parse((await params).alias)
  const host = findHost(alias)
  if (!host) throw new ApiError('Host not found', 404)
  return ok({ host })
})

export const PATCH = route<Params>(async (request, { params }) => {
  const { db, user, session, clientIp } = requireUser(request)
  const original = aliasSchema.parse((await params).alias)
  const current = findConfiguredHost(original)
  if (!current) throw new ApiError('Host not found', 404)

  const patch = hostUpdateSchema.parse(await jsonBody(request))
  const alias = patch.alias ?? original
  const renaming = alias !== original

  // A password is sealed to its alias, and moving it needs the vault open.
  // Discarding it is the user's call, not a side effect.
  if (
    renaming &&
    !patch.dropPassword &&
    storedAliases().includes(original) &&
    vaultState(session.sessionId) !== 'open'
  ) {
    throw new ApiError(
      `The vault is locked, so the stored password of "${original}" cannot move to the new name. ` +
        'Rename anyway and forget it? It will be asked for on the next connection.',
      LOCKED,
    )
  }

  // Start from what the block declares by itself: if the user does not touch
  // a directive that was inherited from "Host *", it must stay inherited.
  const own = readHostOwnValues(original) ?? {}
  updateConfiguredHost(original, {
    alias,
    hostname: patch.hostname ?? own.hostname ?? current.hostname,
    user: patch.user ?? own.user ?? null,
    port: patch.port ?? own.port ?? 22,
    identityFile: patch.identityFile ?? own.identityFile ?? null,
  })

  let password: PasswordRename = 'none'
  if (renaming) {
    try {
      password = renamePassword(session.sessionId, original, alias)
    } catch (error) {
      logger.warn('Could not move the stored password after a rename', {
        from: original,
        error: (error as Error).message,
      })
    }
    record(db, {
      userId: user.id,
      action: 'host.renamed',
      targetId: alias,
      clientIp,
      detail: `${original} -> ${alias}`,
    })
  }

  record(db, { userId: user.id, action: 'host.updated', targetId: alias, clientIp })
  return ok({ host: findHost(alias), password })
})

export const DELETE = route<Params>(async (request, { params }) => {
  const { db, user, clientIp } = requireUser(request)
  const alias = aliasSchema.parse((await params).alias)

  if (!deleteHost(alias)) throw new ApiError('Host not found', 404)

  // A password left behind would be offered to the next host given this
  // alias, which may be a different machine.
  try {
    if (forgetPassword(alias)) {
      record(db, { userId: user.id, action: 'credential.deleted', targetId: alias, clientIp })
    }
  } catch (error) {
    logger.warn('Could not remove the stored password of a deleted host', {
      alias,
      error: (error as Error).message,
    })
  }

  record(db, { userId: user.id, action: 'host.deleted', targetId: alias, clientIp })
  return ok({ deleted: true })
})
