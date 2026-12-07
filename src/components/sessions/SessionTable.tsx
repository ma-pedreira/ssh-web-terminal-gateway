'use client'

import { Button, Panel } from '@/components/ui/primitives'
import { SessionRow, type SessionRowProps } from '@/components/sessions/SessionRow'
import type { SessionSummary } from '#types'

export function SessionTable({
  sessions,
  onResume,
  onClose,
  onClearHistory,
  onEditLabel,
  onTogglePin,
}: Omit<SessionRowProps, 'session'> & {
  readonly sessions: readonly SessionSummary[]
  readonly onClearHistory: () => Promise<void>
}) {
  // Only finished, unpinned ones are deleted: live sessions still hold an SSH
  // connection on the server, and pinning is how the user keeps one.
  const finished = sessions.filter(
    (session) => !session.pinned && (session.status === 'closed' || session.status === 'failed'),
  ).length

  return (
    <Panel
      title="Sessions"
      aside={
        <div className="flex items-center gap-3">
          <span className="label-tech">{sessions.length} recorded</span>
          {finished > 0 ? (
            <Button
              tone="rose"
              onClick={() => {
                if (
                  window.confirm(
                    `Delete ${finished} finished ${finished === 1 ? 'session' : 'sessions'} from the history? Live and pinned ones are kept.`,
                  )
                ) {
                  void onClearHistory()
                }
              }}
            >
              Clear history
            </Button>
          ) : null}
        </div>
      }
    >
      {sessions.length === 0 ? (
        <p className="p-4 text-ink-faint">No sessions yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-[11px]">
            <thead>
              <tr className="border-b border-hairline text-left">
                <th className="w-8 py-2 pl-3" aria-label="Pinned" />
                <th className="label-tech px-3 py-2 font-normal">Session</th>
                <th className="label-tech px-3 py-2 font-normal">Status</th>
                <th className="label-tech px-3 py-2 font-normal">Started</th>
                <th className="label-tech px-3 py-2 font-normal">Last used</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {sessions.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  onResume={onResume}
                  onClose={onClose}
                  onEditLabel={onEditLabel}
                  onTogglePin={onTogglePin}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}
