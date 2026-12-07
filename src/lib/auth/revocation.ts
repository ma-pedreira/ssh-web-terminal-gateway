/**
 * Tells long-lived connections that application sessions have ended.
 *
 * The terminal WebSocket is authorised once, when it opens. Deleting the
 * session row is not enough: the socket would keep driving the shell until
 * its next heartbeat. Whoever ends sessions announces it here, and the
 * gateway closes the matching sockets at once.
 *
 * Shared through globalThis: the gateway runs from server.ts and the API
 * routes from the Next bundle, two copies of this module in one process.
 */
type Listener = (sessionIds: ReadonlySet<string>) => void

interface Registry {
  readonly listeners: Set<Listener>
}

const globalKey = Symbol.for('ssh-web.session-revocation')
const store = globalThis as unknown as Record<symbol, Registry | undefined>
const state: Registry = store[globalKey] ?? { listeners: new Set<Listener>() }
store[globalKey] = state

/** Subscribes to revocations. Returns the function that unsubscribes. */
export function onSessionsRevoked(listener: Listener): () => void {
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

export function announceRevoked(sessionIds: readonly string[]): void {
  if (sessionIds.length === 0) return
  const ids = new Set(sessionIds)
  for (const listener of [...state.listeners]) {
    try {
      listener(ids)
    } catch {
      // One failing connection must not stop the others from being closed.
    }
  }
}
