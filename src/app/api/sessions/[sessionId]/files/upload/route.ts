import { onSessionsRevoked } from '#lib/auth/revocation'
import { record } from '#lib/repos/audit'
import * as manager from '#lib/ssh/session-manager'
import { RemoteFileError } from '#lib/ssh/remote-files'
import { checkRemoteUpload, uploadRemote } from '#lib/ssh/remote-upload'
import { ApiError, ok } from '#lib/api/respond'
import { route } from '#lib/api/route'
import { requireUser } from '#lib/api/guard'
import { idSchema, uploadQuerySchema } from '#lib/validation/schemas'

interface Params {
  readonly params: Promise<{ readonly sessionId: string }>
}

/**
 * Writes the request body as a file on the remote host. It is streamed:
 * nothing is stored on this server. With `check=1` there is no body and it
 * only answers whether the file could be written.
 */
export const POST = route<Params>(async (request, { params }) => {
  const { db, user, session, clientIp } = requireUser(request)
  const sessionId = idSchema.parse((await params).sessionId)
  const query = uploadQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams))
  const target = { folder: query.path, name: query.name, overwrite: query.overwrite === '1' }

  const length = request.headers.get('content-length')
  if (query.check !== '1' && (length === null || !/^\d+$/.test(length))) {
    throw new ApiError('The size of the file is missing', 411)
  }

  const lease = manager.borrowConnection(db, sessionId, user.id)
  if (!lease) throw new ApiError('This session is no longer alive on the server', 404)

  const abort = new AbortController()
  // Signing out, or changing the password elsewhere, also cuts transfers.
  const stopWatching = onSessionsRevoked((ended) => {
    if (ended.has(session.sessionId)) abort.abort(new RemoteFileError('The session has ended', 401))
  })
  try {
    if (query.check === '1') {
      await checkRemoteUpload(lease.client, target)
      return ok({ writable: true })
    }
    const result = await uploadRemote(lease.client, target, request.body, Number(length), abort.signal)
    record(db, {
      userId: user.id,
      action: 'file.uploaded',
      targetId: sessionId,
      clientIp,
      detail: `${lease.hostAlias}: ${result.path} (${result.size} bytes${result.replaced ? ', replaced' : ''})`,
    })
    return ok(result)
  } finally {
    stopWatching()
    lease.release()
  }
})
