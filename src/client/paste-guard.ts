/**
 * Pasting into a shell runs every line that ends in a line break. When the
 * remote shell enables bracketed paste (bash 5.1+, zsh, fish), it receives
 * the text as a block and runs nothing until Enter, so there is no risk. When
 * it does not, a multi-line paste executes straight away: the user is asked.
 * Escape and other control characters are flagged in every case: they are
 * invisible, and an escape sequence can end the bracket early.
 */

export interface PasteRisk {
  /** Lines that would run, counting a last one without a line break. */
  readonly lines: number
  /** Whether the text hides control characters other than tab and line breaks. */
  readonly control: boolean
  /** Whether line breaks are a risk: they are unless the shell brackets pastes. */
  readonly runs: boolean
}

// Tab, line feed and carriage return are ordinary text.
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const LINE_BREAK = /\r\n|\r|\n/

export function pasteRisk(text: string, bracketed: boolean): PasteRisk | null {
  const control = CONTROL.test(text)
  const breaks = LINE_BREAK.test(text)
  if (!control && (!breaks || bracketed)) return null

  const parts = text.split(LINE_BREAK)
  const lines = parts.length > 1 && parts.at(-1) === '' ? parts.length - 1 : parts.length
  return { lines, control, runs: breaks && !bracketed }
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
  bracketed: boolean,
  ask: (message: string) => boolean = (message) => window.confirm(message),
): boolean {
  const risk = pasteRisk(text, bracketed)
  return risk === null || ask(describe(risk))
}
