'use client'

import { useState, type FormEvent, type KeyboardEvent } from 'react'
import { Badge, Button, Dot } from '@/components/ui/primitives'
import type { SessionSummary, SshSessionStatus } from '#types'

const STATUS: Record<SshSessionStatus, { readonly tone: 'lime' | 'amber' | 'neutral' | 'rose' | 'cyan'; readonly text: string }> = {
  connecting: { tone: 'cyan', text: 'connecting' },
  active: { tone: 'lime', text: 'active' },
  suspended: { tone: 'amber', text: 'suspended' },
  closed: { tone: 'neutral', text: 'closed' },
  failed: { tone: 'rose', text: 'failed' },
}

const NAME_MAX = 60

function when(value: string): string {
  const date = new Date(`${value.replace(' ', 'T')}Z`)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function PinIcon({ filled }: { readonly filled: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden="true">
      <path
        d="M6 1.5h4l-.5 4 2.5 2.5v1.5H8.75V14L8 15l-.75-1V9.5H4V8l2.5-2.5z"
        fill={filled ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export interface SessionRowProps {
  readonly session: SessionSummary
  readonly onResume: (session: SessionSummary) => void
  readonly onClose: (session: SessionSummary) => void
  /** Resolves to whether the name was saved; on failure the input stays open. */
  readonly onRename: (session: SessionSummary, name: string | null) => Promise<boolean>
  readonly onTogglePin: (session: SessionSummary) => void
}

export function SessionRow({ session, onResume, onClose, onRename, onTogglePin }: SessionRowProps) {
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const status = STATUS[session.status]
  const target = `${session.hostUser ?? 'root'}@${session.hostname}:${session.port}`

  async function save(event?: FormEvent) {
    event?.preventDefault()
    if (draft === null || saving) return
    const name = draft.trim()
    setSaving(true)
    try {
      if (await onRename(session, name.length === 0 ? null : name)) setDraft(null)
    } finally {
      setSaving(false)
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') setDraft(null)
  }

  return (
    <tr className={`border-b border-hairline/60 last:border-0 ${session.pinned ? 'bg-cyan/5' : ''}`}>
      <td className="w-8 py-2 pl-3">
        <button
          type="button"
          onClick={() => onTogglePin(session)}
          aria-pressed={session.pinned}
          aria-label={session.pinned ? 'Unpin session' : 'Pin session to the top'}
          title={session.pinned ? 'Unpin' : 'Pin to the top'}
          className={`flex size-6 items-center justify-center hover:text-cyan ${
            session.pinned ? 'text-cyan' : 'text-ink-faint'
          }`}
        >
          <PinIcon filled={session.pinned} />
        </button>
      </td>
      <td className="px-3 py-2">
        {draft !== null ? (
          <form onSubmit={(event) => void save(event)} className="flex items-center gap-2">
            <input
              autoFocus
              value={draft}
              maxLength={NAME_MAX}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={session.hostAlias}
              aria-label="Session name"
              className="w-48 border border-hairline bg-abyss px-2 py-1 text-ink placeholder:text-ink-faint focus:border-cyan/60 focus:outline-none"
            />
            <Button type="submit" disabled={saving}>
              Save
            </Button>
            <Button type="button" tone="neutral" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </form>
        ) : (
          <div className="flex flex-col">
            <span className="text-ink">{session.name ?? session.hostAlias}</span>
            <span className="text-ink-faint">
              {session.name ? `${session.hostAlias} · ` : ''}
              {target}
            </span>
          </div>
        )}
      </td>
      <td className="px-3 py-2">
        <Badge tone={status.tone}>
          <Dot tone={status.tone} live={session.status === 'active'} />
          {status.text}
        </Badge>
      </td>
      <td className="px-3 py-2 text-ink-dim">{when(session.startedAt)}</td>
      <td className="px-3 py-2 text-ink-dim">{when(session.lastActivityAt)}</td>
      <td className="px-3 py-2">
        <div className="flex items-center justify-end gap-2">
          {session.resumable ? null : (
            <span className="text-ink-faint">{session.closeReason ?? '—'}</span>
          )}
          {draft === null ? (
            <Button tone="neutral" onClick={() => setDraft(session.name ?? '')}>
              Rename
            </Button>
          ) : null}
          {session.resumable ? (
            <>
              <Button onClick={() => onResume(session)}>Resume</Button>
              <Button tone="rose" onClick={() => onClose(session)}>
                Close
              </Button>
            </>
          ) : null}
        </div>
      </td>
    </tr>
  )
}
