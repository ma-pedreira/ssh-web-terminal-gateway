/**
 * Paths of the remote host, as SFTP returns them: absolute, with forward
 * slashes and already resolved, on Windows servers too (/C:/Users).
 */
export function joinRemote(folder: string, name: string): string {
  return folder.endsWith('/') ? `${folder}${name}` : `${folder}/${name}`
}

/** Containing folder, or null at the root. */
export function parentOf(path: string): string | null {
  if (path === '/' || path === '') return null
  const cut = path.lastIndexOf('/')
  return cut <= 0 ? '/' : path.slice(0, cut)
}

const UNITS = ['KB', 'MB', 'GB', 'TB'] as const

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${UNITS[unit]}`
}
