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
