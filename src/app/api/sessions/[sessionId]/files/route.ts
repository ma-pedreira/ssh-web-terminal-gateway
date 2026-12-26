import * as manager from '#lib/ssh/session-manager'
import { listRemote } from '#lib/ssh/remote-files'
import { ApiError, ok } from '#lib/api/respond'
import { route } from '#lib/api/route'
import { requireUser } from '#lib/api/guard'
import { idSchema, remotePathSchema } from '#lib/validation/schemas'

interface Params {
  readonly params: Promise<{ readonly sessionId: string }>
}

/** Lists a folder of the remote host, over the live session's connection. */
export const GET = route<Params>(async (request, { params }) => {
  const { db, user } = requireUser(request)
  const sessionId = idSchema.parse((await params).sessionId)
  const path = remotePathSchema.parse(new URL(request.url).searchParams.get('path') ?? '')

  const lease = manager.borrowConnection(db, sessionId, user.id)
  if (!lease) throw new ApiError('This session is no longer alive on the server', 404)
  try {
    return ok(await listRemote(lease.client, path))
  } finally {
    lease.release()
  }
})
