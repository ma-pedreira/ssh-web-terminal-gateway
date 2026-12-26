'use client'

import type { ApiResponse } from '#types'

const CSRF_COOKIE = 'ssh_web_csrf'
const CSRF_HEADER = 'x-ssh-web-csrf'

function csrfToken(): string {
  const match = document.cookie.split(';').find((part) => part.trim().startsWith(`${CSRF_COOKIE}=`))
  return match ? decodeURIComponent(match.split('=').slice(1).join('=').trim()) : ''
}

export class ApiRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
  }
}

/** Sends a file as the request body, reporting progress, which fetch cannot do. */
export function uploadFile(
  path: string,
  file: Blob,
  options: { readonly onProgress: (sent: number) => void; readonly signal: AbortSignal },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', path)
    request.setRequestHeader('Content-Type', 'application/octet-stream')
    request.setRequestHeader(CSRF_HEADER, csrfToken())
    request.upload.onprogress = (event) => options.onProgress(event.loaded)
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) {
        resolve()
        return
      }
      let message = 'The upload failed'
      try {
        message = (JSON.parse(request.responseText) as ApiResponse<never>).error ?? message
      } catch {
        // Not JSON: a proxy in between answered. The generic message stands.
        if (request.status === 413) message = 'The proxy in front of ssh-web does not allow files this large'
      }
      reject(new ApiRequestError(message, request.status))
    }
    request.onerror = () => reject(new ApiRequestError('The connection was cut during the upload', 0))
    request.onabort = () => reject(new ApiRequestError('Upload cancelled', 0))
    options.signal.addEventListener('abort', () => request.abort(), { once: true })
    if (options.signal.aborted) request.abort()
    else request.send(file)
  })
}

/** Single API client: attaches the CSRF token and unwraps the response. */
export async function api<T>(
  path: string,
  options: { readonly method?: string; readonly body?: unknown } = {},
): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {}

  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET' && method !== 'HEAD') headers[CSRF_HEADER] = csrfToken()

  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })

  let payload: ApiResponse<T>
  try {
    payload = (await response.json()) as ApiResponse<T>
  } catch {
    throw new ApiRequestError('Unreadable response from the server', response.status)
  }

  if (!response.ok || !payload.success) {
    throw new ApiRequestError(payload.error ?? 'The request failed', response.status)
  }

  return payload.data as T
}
