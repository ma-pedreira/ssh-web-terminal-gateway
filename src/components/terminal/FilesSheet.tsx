'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiRequestError } from '@/client/api'
import { formatSize, joinRemote, parentOf } from '@/client/remote-path'
import { Button } from '@/components/ui/primitives'
import { Sheet } from '@/components/terminal/TextSheet'
import type { RemoteEntry, RemoteListing } from '#types'

function when(value: string | null): string {
  return value ? new Date(value).toLocaleString() : ''
}

/** Lets the browser save it: it streams to disk and shows its own progress. */
function startDownload(url: string): void {
  const link = document.createElement('a')
  link.href = url
  link.download = ''
  document.body.append(link)
  link.click()
  link.remove()
}

/** Folders of the remote host, to download files from them. */
export function FilesSheet({
  sessionId,
  autoFocus,
  onClose,
}: {
  readonly sessionId: string
  /** Off on touch screens, where it would open the on-screen keyboard. */
  readonly autoFocus: boolean
  readonly onClose: () => void
}) {
  const [listing, setListing] = useState<RemoteListing | null>(null)
  const [path, setPath] = useState('')
  const [hidden, setHidden] = useState(false)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Only the answer to the last request counts: a slow folder must not
  // replace the one opened after it.
  const latest = useRef(0)
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/files`

  const run = useCallback(async (work: (isCurrent: () => boolean) => Promise<void>) => {
    const ticket = ++latest.current
    const isCurrent = () => ticket === latest.current
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await work(isCurrent)
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof ApiRequestError ? cause.message : 'Could not reach the server')
    } finally {
      if (isCurrent()) setBusy(false)
    }
  }, [])

  const fetchFile = useCallback(
    async (target: string, isCurrent: () => boolean) => {
      const url = `${base}/download?path=${encodeURIComponent(target)}`
      // Asked first because a download that fails cannot explain why.
      const { name } = await api<{ name: string }>(`${url}&check=1`)
      if (!isCurrent()) return
      startDownload(url)
      setNotice(`Downloading ${name}`)
    },
    [base],
  )

  const open = useCallback(
    (target: string) =>
      run(async (isCurrent) => {
        const next = await api<RemoteListing>(`${base}?path=${encodeURIComponent(target)}`)
        if (!isCurrent()) return
        if (next.isFile) {
          await fetchFile(next.path, isCurrent)
          return
        }
        setListing(next)
        setPath(next.path)
      }),
    [base, fetchFile, run],
  )

  useEffect(() => {
    void open('')
    return () => {
      latest.current += 1
    }
  }, [open])

  const choose = (entry: RemoteEntry): void => {
    if (!listing) return
    const target = joinRemote(listing.path, entry.name)
    if (entry.type === 'directory') void open(target)
    else void run((isCurrent) => fetchFile(target, isCurrent))
  }

  const parent = listing ? parentOf(listing.path) : null
  const entries = listing?.entries.filter((entry) => hidden || !entry.name.startsWith('.')) ?? []
  const concealed = (listing?.entries.length ?? 0) - entries.length

  return (
    <Sheet
      title="Download files"
      onClose={onClose}
      actions={
        <label className="flex items-center gap-2 text-[11px] text-ink-dim">
          <input type="checkbox" checked={hidden} onChange={(event) => setHidden(event.target.checked)} />
          Hidden files
        </label>
      }
    >
      <form
        className="flex flex-wrap items-center gap-2 border-b border-hairline px-3 py-2"
        onSubmit={(event) => {
          event.preventDefault()
          void open(path)
        }}
      >
        <Button type="button" tone="neutral" disabled={parent === null} onClick={() => parent && void open(parent)}>
          Up
        </Button>
        <Button type="button" tone="neutral" onClick={() => void open('')}>
          Home
        </Button>
        <input
          autoFocus={autoFocus}
          value={path}
          onChange={(event) => setPath(event.target.value)}
          aria-label="Path on the host"
          placeholder="Path on the host"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="min-w-40 flex-1 border border-hairline bg-abyss px-2 py-1 text-base text-ink placeholder:text-ink-faint focus:border-cyan/60 focus:outline-none sm:text-xs"
        />
        <Button type="submit">Go</Button>
      </form>

      <div role="status" className="text-[11px]">
        {error ? <p className="border-b border-hairline bg-rose/5 px-3 py-1.5 text-rose">{error}</p> : null}
        {notice ? <p className="border-b border-hairline bg-lime/5 px-3 py-1.5 text-lime">{notice}</p> : null}
      </div>

      <div className={`min-h-0 flex-1 overflow-y-auto ${busy ? 'opacity-60' : ''}`} aria-busy={busy}>
        {listing === null ? (
          busy ? <p className="p-3 text-ink-faint">Reading the folder</p> : null
        ) : entries.length === 0 ? (
          <p className="p-3 text-ink-faint">
            {concealed > 0 ? 'Only hidden files here.' : 'This folder is empty.'}
          </p>
        ) : (
          <ul className="text-xs">
            {entries.map((entry) => (
              <li key={entry.name} className="border-b border-hairline/60">
                <button
                  type="button"
                  disabled={entry.type === 'other'}
                  onClick={() => choose(entry)}
                  title={entry.type === 'other' ? 'Not a regular file' : undefined}
                  className="flex w-full items-baseline gap-3 px-3 py-2 text-left hover:bg-cyan/5 disabled:opacity-40"
                >
                  <span className={`min-w-0 flex-1 break-all ${entry.type === 'directory' ? 'text-cyan' : 'text-ink'}`}>
                    {entry.name}
                    {entry.type === 'directory' ? '/' : ''}
                  </span>
                  <span className="shrink-0 text-ink-dim">
                    {entry.type === 'file' ? formatSize(entry.size) : ''}
                  </span>
                  <span className="hidden w-44 shrink-0 text-right text-ink-faint sm:inline">
                    {when(entry.modifiedAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {listing?.truncated ? (
          <p className="p-3 text-[11px] text-amber">
            This folder has more entries than can be shown. Type the full path of the one you want.
          </p>
        ) : null}
      </div>
    </Sheet>
  )
}
