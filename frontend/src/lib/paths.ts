// Printable filename characters, including the joiners used by scripts and emoji.
const ALLOWED_PATH = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\u200c\u200d]{1,4096}$/u

/** Gallery paths are literal identifiers. A name containing "%20" is distinct from one with a space. */
export function sanitizePath(raw: string): string {
  if (typeof raw !== 'string' || raw.includes('\\') || raw.includes('://') || /^\/*[a-z]:\//i.test(raw)) return '/'
  const path = `/${raw}`.replace(/\/{2,}/g, '/').replace(/\/$/, '')
  if (!ALLOWED_PATH.test(path) || /\/\.{1,2}(?:\/|$)/.test(path)) return '/'
  return path
}

export function joinPath(a: string, b: string): string {
  const cleanA = a.replace(/\/+$/, '')
  const cleanB = b.replace(/^\/+/, '')
  const joined = [cleanA, cleanB].filter(Boolean).join('/')
  return joined.startsWith('/') ? joined : `/${joined}`
}

export function getParentPath(path: string): string {
  const normalized = sanitizePath(path)
  return normalized.slice(0, normalized.lastIndexOf('/')) || '/'
}

/** Scope by directory segments, so Run 1 never includes Run 10. */
export function folderContains(folder: string): (path: string) => boolean {
  const prefix = folder.endsWith('/') ? folder : folder + '/'
  return path => path.startsWith(prefix)
}

export function getImageLabel(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return path.slice(slash + 1) || path.split(/[\\/]/).filter(Boolean).pop() || path
}

// A longer list can hide a replacement in the middle. Only reuse the old
// index if the full window survives, in order, at one edge of the new list.
export function pathWindowChange(
  previous: readonly string[],
  paths: readonly string[],
  start = previous[0] === paths[0] ? 0 : paths.length - previous.length,
): 'before' | 'after' | 'same' | 'replace' {
  const extra = paths.length - previous.length
  if (!previous.length || extra < 0 || (start !== 0 && start !== extra)) return 'replace'
  if (previous !== paths) {
    for (let i = 0; i < previous.length; i++) {
      if (previous[i] !== paths[i + start]) return 'replace'
    }
  }
  if (!extra) return 'same'
  return start ? 'before' : 'after'
}

export function addedPaths(previous: readonly string[], paths: readonly string[]): readonly string[] | null {
  switch (pathWindowChange(previous, paths)) {
    case 'before': return paths.slice(0, paths.length - previous.length)
    case 'after': return paths.slice(previous.length)
    case 'same': return []
    case 'replace': return null
  }
}
