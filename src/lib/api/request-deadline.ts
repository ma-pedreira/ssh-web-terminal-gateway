import type { IncomingMessage, Server, ServerResponse } from 'node:http'

/** What Node allows by default for a request to arrive in full. */
const REQUEST_TIMEOUT_MS = 300_000
/** After answering, how long the rest of an unwanted body is tolerated. */
const DRAIN_TIMEOUT_MS = 30_000

const UPLOAD_PATH = /^\/api\/sessions\/[^/?]+\/files\/upload(?:\?|$)/

export function isUpload(method: string | undefined, url: string | undefined): boolean {
  return method === 'POST' && UPLOAD_PATH.test(url ?? '')
}

/**
 * Node cuts any request that takes over five minutes to arrive, which would
 * cut large uploads. The limit is per server, so it is turned off and applied
 * here to everything else: without it, a client sending one byte at a time
 * could hold connections open. Uploads have their own stall timeout.
 */
export function disableServerTimeout(server: Server): void {
  server.requestTimeout = 0
}

export function limitArrival(request: IncomingMessage, response: ServerResponse): void {
  const cutAfter = (ms: number): void => {
    if (request.complete) return
    const timer = setTimeout(() => {
      if (!request.complete) request.socket.destroy()
    }, ms)
    timer.unref()
    request.once('close', () => clearTimeout(timer))
  }
  if (!isUpload(request.method, request.url)) cutAfter(REQUEST_TIMEOUT_MS)
  // An upload refused halfway: the browser gets time to read the answer.
  else response.once('finish', () => cutAfter(DRAIN_TIMEOUT_MS))
}
