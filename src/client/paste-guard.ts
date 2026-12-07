/**
 * Pasting into a shell runs every line that ends in a line break, so a
 * multi-line paste asks first, saying how many lines it has.
 *
 * Bracketed paste mode is not trusted to skip the question: the terminal
 * turns it on when the remote side prints ESC[?2004h, and anything the
 * remote prints can do that (a hostile file shown with cat, a program that
 * crashed without resetting it) while the shell is not bracketing at all.
 *
 * Escape and other control characters are flagged too: they are invisible,
 * and an escape sequence can end a bracketed paste early.
 */

export interface PasteRisk {
  /** Lines that would run, counting a last one without a line break. */
  readonly lines: number
  /** Whether the text hides control characters other than tab and line breaks. */
  readonly control: boolean
  /** Whether it has line breaks the shell may act on as they arrive. */
  readonly runs: boolean
}

export interface PasteCheck {
  /**
   * Skip the line check, for text the user has just seen in full (the paste
   * box). Control characters are still flagged: they do not show there.
   */
  readonly linesVisible?: boolean
}

// Tab, line feed and carriage return are ordinary text.
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const LINE_BREAK = /\r\n|\r|\n/

export function pasteRisk(text: string, check: PasteCheck = {}): PasteRisk | null {
  const control = CONTROL.test(text)
  const runs = !check.linesVisible && LINE_BREAK.test(text)
  if (!control && !runs) return null

  const parts = text.split(LINE_BREAK)
  const lines = parts.length > 1 && parts.at(-1) === '' ? parts.length - 1 : parts.length
  return { lines, control, runs }
}

function describe(risk: PasteRisk): string {
  const parts: string[] = []
  if (risk.runs) {
    parts.push(
      risk.lines > 1
        ? `This text has ${risk.lines} lines. The remote shell may run each one as soon as it is pasted.`
        : 'This text ends with a line break. The remote shell may run it as soon as it is pasted.',
    )
  }
  if (risk.control) parts.push('This text contains hidden control characters, such as escape sequences.')
  parts.push('Paste it anyway?')
  return parts.join('\n\n')
}

/** True when the paste may go ahead, asking the user only if there is a risk. */
export function confirmPaste(
  text: string,
  check: PasteCheck = {},
  ask: (message: string) => boolean = (message) => window.confirm(message),
): boolean {
  const risk = pasteRisk(text, check)
  return risk === null || ask(describe(risk))
}
