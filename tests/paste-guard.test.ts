import { describe, expect, it, vi } from 'vitest'
import { confirmPaste, pasteRisk } from '@/client/paste-guard'

describe('pasteRisk', () => {
  it('lets a single line through', () => {
    expect(pasteRisk('ls -la')).toBeNull()
  })

  it('flags text with line breaks, counting the lines that would run', () => {
    expect(pasteRisk('rm -rf build\nmake')).toEqual({ lines: 2, control: false, runs: true })
    expect(pasteRisk('reboot\n')).toEqual({ lines: 1, control: false, runs: true })
    expect(pasteRisk('a\r\nb\r\nc')).toEqual({ lines: 3, control: false, runs: true })
  })

  it('skips the line check for text the user has just seen in full', () => {
    expect(pasteRisk('make\nmake install', { linesVisible: true })).toBeNull()
  })

  it('always flags escape and other control characters', () => {
    expect(pasteRisk('echo hi\x1b[201~\nreboot', { linesVisible: true })).toEqual({
      lines: 2,
      control: true,
      runs: false,
    })
    expect(pasteRisk('a\x07b')).toEqual({ lines: 1, control: true, runs: false })
  })

  it('does not count a tab as a control character', () => {
    expect(pasteRisk('a\tb')).toBeNull()
  })
})

describe('confirmPaste', () => {
  it('does not ask when there is no risk', () => {
    const ask = vi.fn((_message: string) => false)
    expect(confirmPaste('ls', {}, ask)).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('asks, says how many lines, and follows the answer', () => {
    const ask = vi.fn((_message: string) => false)
    expect(confirmPaste('a\nb\nc', {}, ask)).toBe(false)
    expect(ask.mock.calls[0]?.[0]).toMatch(/3 lines/)
    expect(confirmPaste('a\nb', {}, () => true)).toBe(true)
  })

  it('warns about hidden control characters without mentioning lines', () => {
    const ask = vi.fn((_message: string) => true)
    confirmPaste('a\x1bb', {}, ask)
    expect(ask.mock.calls[0]?.[0]).toMatch(/control characters/)
    expect(ask.mock.calls[0]?.[0]).not.toMatch(/line break/)
  })
})
