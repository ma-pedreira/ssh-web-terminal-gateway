import { describe, expect, it, vi } from 'vitest'
import { confirmPaste, pasteRisk } from '@/client/paste-guard'

describe('pasteRisk', () => {
  it('lets a single line through', () => {
    expect(pasteRisk('ls -la', false)).toBeNull()
  })

  it('flags text with line breaks when the shell does not bracket pastes', () => {
    expect(pasteRisk('rm -rf build\nmake', false)).toEqual({ lines: 2, control: false, runs: true })
    expect(pasteRisk('reboot\n', false)).toEqual({ lines: 1, control: false, runs: true })
    expect(pasteRisk('a\r\nb\r\nc', false)).toEqual({ lines: 3, control: false, runs: true })
  })

  it('trusts line breaks when the shell brackets pastes: they are not run on their own', () => {
    expect(pasteRisk('make\nmake install', true)).toBeNull()
  })

  it('always flags escape and other control characters', () => {
    expect(pasteRisk('echo hi\x1b[201~\nreboot', true)).toEqual({ lines: 2, control: true, runs: false })
    expect(pasteRisk('a\x07b', true)).toEqual({ lines: 1, control: true, runs: false })
  })

  it('does not count a tab as a control character', () => {
    expect(pasteRisk('a\tb', false)).toBeNull()
  })
})

describe('confirmPaste', () => {
  it('does not ask when there is no risk', () => {
    const ask = vi.fn((_message: string) => false)
    expect(confirmPaste('ls', false, ask)).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('asks, says how many lines, and follows the answer', () => {
    const ask = vi.fn((_message: string) => false)
    expect(confirmPaste('a\nb\nc', false, ask)).toBe(false)
    expect(ask.mock.calls[0]?.[0]).toMatch(/3 lines/)
    expect(confirmPaste('a\nb', false, () => true)).toBe(true)
  })

  it('warns about hidden control characters', () => {
    const ask = vi.fn((_message: string) => true)
    confirmPaste('a\x1bb', true, ask)
    expect(ask.mock.calls[0]?.[0]).toMatch(/control characters/)
    expect(ask.mock.calls[0]?.[0]).not.toMatch(/line break/)
  })
})
