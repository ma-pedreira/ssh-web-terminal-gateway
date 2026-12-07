import { changePassword } from '#lib/auth/change-password'
import { ok } from '#lib/api/respond'
import { jsonBody, route } from '#lib/api/route'
import { requireUser } from '#lib/api/guard'
import { changePasswordSchema } from '#lib/validation/schemas'

/**
 * Changes the sign-in password of the signed-in user. Requires the current
 * one, re-encrypts the vault and signs out every other device.
 */
export const POST = route(async (request: Request) => {
  const { db, user, session, clientIp } = requireUser(request)
  const input = changePasswordSchema.parse(await jsonBody(request))
  const result = await changePassword(db, user, session.sessionId, { ...input, clientIp })
  return ok(result)
})
