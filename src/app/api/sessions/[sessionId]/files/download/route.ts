import { onSessionsRevoked } from '#lib/auth/revocation'
import { record } from '#lib/repos/audit'
import * as manager from '#lib/ssh/session-manager'
import { attachmentHeader, openRemoteDownload } from '#lib/ssh/remote-files'
import { ApiError, fail, ok } from '#lib/api/respond'
import { route } from '#lib/api/route'
import { requireUser } from '#lib/api/guard'
import { idSchema, remotePathSchema } from '#lib/validation/schemas'

interface Params {
  readonly params: Promise<{ readonly sessionId: string }>
}

/**
 * Sends a file of the remote host to the browser. It is streamed: nothing is
 * written to this server's disk, and a slow browser slows the reading down.
 *
 * With `check=1` the file is only opened and closed. The browser saves a
 * download on its own and cannot show why one failed, so the interface asks
 * first.
 */
export const GET = route<Params>(async (request, { params }) => {
  const { db, user, session, clientIp } = requireUser(request)
  const sessionId = idSchema.parse((await params).sessionId)
  const query = new URL(request.url).searchParams
  const path = remotePathSchema.parse(query.get('path') ?? '')

  const lease = manager.borrowConnection(db, sessionId, user.id)
  if (!lease) throw new ApiError('This session is no longer alive on the server', 404)

  let stopWatching: () => void = () => undefined
  const download = await openRemoteDownload(lease.client, path, () => {
    stopWatching()
    lease.release()
  }).catch((error: unknown) => {
    lease.release()
    throw error
  })

  if (query.get('check') === '1') {
    download.abort('Only checking')
    return ok({ name: download.name, size: download.size })
  }

  try {
    // Signing out, or changing the password elsewhere, also cuts transfers.
    stopWatching = onSessionsRevoked((ended) => {
      if (ended.has(session.sessionId)) download.abort('The session has ended')
    })
    record(db, {
      userId: user.id,
      action: 'file.downloaded',
      targetId: sessionId,
      clientIp,
      detail: `${lease.hostAlias}: ${download.path} (${download.size ?? 'unknown'} bytes)`,
    })
    return new Response(download.body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': attachmentHeader(download.name),
        'Cache-Control': 'no-store, no-transform',
        ...(download.size === null ? {} : { 'Content-Length': String(download.size) }),
      },
    })
  } catch (error) {
    download.abort('The download could not start')
    throw error
  }
})

/** Next would answer HEAD by running GET, which would open a transfer nobody reads. */
export const HEAD = route<Params>(async () => fail('Method not allowed', 405))
