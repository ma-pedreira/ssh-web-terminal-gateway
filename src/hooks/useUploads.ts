'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiRequestError, uploadFile } from '@/client/api'

export interface UploadProgress {
  readonly name: string
  readonly percent: number
  /** Position in the batch, from 1. */
  readonly index: number
  readonly total: number
}

export interface UploadOutcome {
  readonly uploaded: readonly string[]
  readonly errors: readonly string[]
}

const CONFLICT = 409

/** Uploads a batch one file after another, asking before replacing any. */
export function useUploads(base: string) {
  const [progress, setProgress] = useState<UploadProgress | null>(null)
  const current = useRef<AbortController | null>(null)

  const cancel = useCallback(() => current.current?.abort(), [])
  // Leaving the terminal cancels: there would be nobody to report to.
  useEffect(() => () => current.current?.abort(), [])

  const upload = useCallback(
    async (folder: string, files: readonly File[]): Promise<UploadOutcome | null> => {
      if (current.current || files.length === 0) return null
      const controller = new AbortController()
      current.current = controller
      const uploaded: string[] = []
      const errors: string[] = []

      const sendOne = async (file: File, index: number): Promise<void> => {
        const url = (overwrite: boolean) =>
          `${base}/upload?${new URLSearchParams({ path: folder, name: file.name, overwrite: overwrite ? '1' : '0' })}`
        const report = (sent: number) =>
          setProgress({
            name: file.name,
            percent: file.size === 0 ? 100 : Math.min(100, Math.floor((sent / file.size) * 100)),
            index: index + 1,
            total: files.length,
          })
        report(0)

        // Asked first so that a large file is not sent only to be refused.
        let overwrite = false
        try {
          await api(`${url(false)}&check=1`, { method: 'POST' })
        } catch (cause) {
          if (!(cause instanceof ApiRequestError) || cause.status !== CONFLICT) throw cause
          if (!window.confirm(`${cause.message}. Replace it?`)) return
          overwrite = true
          await api(`${url(true)}&check=1`, { method: 'POST' })
        }
        await uploadFile(url(overwrite), file, { onProgress: report, signal: controller.signal })
        uploaded.push(file.name)
      }

      try {
        for (const [index, file] of files.entries()) {
          if (controller.signal.aborted) break
          try {
            await sendOne(file, index)
          } catch (cause) {
            const message = cause instanceof ApiRequestError ? cause.message : 'Could not reach the server'
            errors.push(`${file.name}: ${message}`)
          }
        }
      } finally {
        current.current = null
        setProgress(null)
      }
      return { uploaded, errors }
    },
    [base],
  )

  return { progress, upload, cancel }
}
