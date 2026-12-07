import { findHost } from '#lib/ssh-config/inventory'
import {
  deleteHost,
  findConfiguredHost,
  readHostOwnValues,
  renameConfiguredHost,
  saveHost,
} from '#lib/ssh-config/store'
import { record } from '#lib/repos/audit'
import { ApiError, ok } from '#lib/api/respond'
import { jsonBody, route } from '#lib/api/route'
import { requireUser } from '#lib/api/guard'
import { aliasSchema, hostUpdateSchema } from '#lib/validation/schemas'
import { renamePassword } from '#lib/vault/credentials'

interface Params {
  readonly params: Promise<{ readonly alias: string }>
}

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

  // Renaming goes first: if the new alias is taken, nothing else is written.
  const alias = patch.alias ?? original
  let password: 'moved' | 'dropped' | 'none' = 'none'
  if (alias !== original) {
    try {
      renameConfiguredHost(original, alias)
    } catch (error) {
      throw new ApiError((error as Error).message, 409)
    }
    password = renamePassword(session.sessionId, original, alias)
    record(db, {
      userId: user.id,
      action: 'host.renamed',
      targetId: alias,
      clientIp,
      detail: `${original} -> ${alias}`,
    })
  }

  const own = readHostOwnValues(alias) ?? {}

  // Start from what the block declares by itself: if the user does not touch
  // a directive that was inherited from "Host *", it must stay inherited.
  saveHost({
    alias,
    hostname: patch.hostname ?? own.hostname ?? current.hostname,
    user: patch.user ?? own.user ?? null,
    port: patch.port ?? own.port ?? 22,
    identityFile: patch.identityFile ?? own.identityFile ?? null,
  })

  record(db, { userId: user.id, action: 'host.updated', targetId: alias, clientIp })
  return ok({ host: findHost(alias), password })
})

export const DELETE = route<Params>(async (request, { params }) => {
  const { db, user, clientIp } = requireUser(request)
  const alias = aliasSchema.parse((await params).alias)

  if (!deleteHost(alias)) throw new ApiError('Host not found', 404)

  record(db, { userId: user.id, action: 'host.deleted', targetId: alias, clientIp })
  return ok({ deleted: true })
})
