'use client'

import { useState, type FormEvent } from 'react'
import { api, ApiRequestError } from '@/client/api'
import { Button, Field, Notice, Panel } from '@/components/ui/primitives'

interface Result {
  readonly vault: 'rekeyed' | 'untouched' | 'none'
  readonly signedOut: number
}

function describe(result: Result): string {
  const parts = ['Password changed.']
  if (result.vault === 'rekeyed') parts.push('Stored host passwords were re-encrypted and still work.')
  parts.push(
    result.signedOut === 0
      ? 'No other device was signed in.'
      : `${result.signedOut} other ${result.signedOut === 1 ? 'device was' : 'devices were'} signed out.`,
  )
  return parts.join(' ')
}

/** Changes the sign-in password. Its own form: it is not part of the settings. */
export function PasswordPanel() {
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formElement = event.currentTarget
    const form = new FormData(formElement)
    const currentPassword = String(form.get('currentPassword') ?? '')
    const newPassword = String(form.get('newPassword') ?? '')
    setError(null)
    setDone(null)

    if (newPassword !== String(form.get('confirmPassword') ?? '')) {
      setError('The new password and its confirmation do not match.')
      return
    }

    setBusy(true)
    try {
      const result = await api<Result>('/api/auth/password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      })
      formElement.reset()
      setDone(describe(result))
    } catch (cause) {
      setError(cause instanceof ApiRequestError ? cause.message : 'Could not change the password')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title="Sign-in password">
      <form onSubmit={(event) => void submit(event)} className="grid gap-4 p-4 sm:grid-cols-3">
        <Field
          label="Current password"
          name="currentPassword"
          type="password"
          autoComplete="current-password"
          required
        />
        <Field
          label="New password"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          minLength={12}
          required
          hint="At least 12 characters"
        />
        <Field
          label="Repeat the new password"
          name="confirmPassword"
          type="password"
          autoComplete="new-password"
          minLength={12}
          required
        />
        <div className="sm:col-span-3">
          <Notice tone="neutral">
            Changing it signs out every other device. Stored host passwords are re-encrypted with
            the new one, so they keep working.
          </Notice>
        </div>
        {error ? (
          <div className="sm:col-span-3">
            <Notice tone="rose">{error}</Notice>
          </div>
        ) : null}
        {done ? (
          <div className="sm:col-span-3">
            <Notice tone="lime">{done}</Notice>
          </div>
        ) : null}
        <div className="sm:col-span-3">
          <Button type="submit" disabled={busy}>
            {busy ? 'Changing' : 'Change password'}
          </Button>
        </div>
      </form>
    </Panel>
  )
}
