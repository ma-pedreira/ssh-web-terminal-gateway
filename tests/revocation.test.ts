import { describe, expect, it, vi } from 'vitest'
import { announceRevoked, onSessionsRevoked } from '#lib/auth/revocation'

describe('session revocation', () => {
  it('tells every subscriber which sessions ended', () => {
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = onSessionsRevoked(first)
    const stopSecond = onSessionsRevoked(second)

    announceRevoked(['a', 'b'])
    expect(first).toHaveBeenCalledWith(new Set(['a', 'b']))
    expect(second).toHaveBeenCalledWith(new Set(['a', 'b']))
    stopFirst()
    stopSecond()
  })

  it('stops calling a subscriber once it unsubscribes', () => {
    const listener = vi.fn()
    const stop = onSessionsRevoked(listener)
    stop()
    announceRevoked(['a'])
    expect(listener).not.toHaveBeenCalled()
  })

  it('keeps notifying the rest when one subscriber throws', () => {
    const broken = vi.fn(() => {
      throw new Error('boom')
    })
    const healthy = vi.fn()
    const stops = [onSessionsRevoked(broken), onSessionsRevoked(healthy)]
    announceRevoked(['a'])
    expect(healthy).toHaveBeenCalled()
    for (const stop of stops) stop()
  })

  it('does nothing for an empty list', () => {
    const listener = vi.fn()
    const stop = onSessionsRevoked(listener)
    announceRevoked([])
    expect(listener).not.toHaveBeenCalled()
    stop()
  })
})
