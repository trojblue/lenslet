import { workspaceId } from '../lib/workspace'

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i

export function apiBase(): string {
  const envBase = import.meta.env.VITE_API_BASE
  if (!envBase) return ''
  const location = typeof window === 'undefined' ? new URL('http://localhost') : window.location
  try {
    const target = new URL(envBase, location.origin)
    // A shared link must never redirect its visitors to the developer's localhost.
    const localPage = LOCAL_HOST.test(location.hostname) || /.+\.localhost$/i.test(location.hostname)
    return !localPage && LOCAL_HOST.test(target.hostname) ? '' : target.origin
  } catch {
    return ''
  }
}

export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${apiBase()}${normalizedPath}`
}

// Browser-managed requests such as EventSource and downloads cannot set headers.
export function workspaceResourceUrl(path: string): string {
  const id = workspaceId()
  return apiUrl(id ? `${path}${path.includes('?') ? '&' : '?'}lenslet_workspace=${encodeURIComponent(id)}` : path)
}

export function logApiBaseForDev(): void {
  try {
    if (import.meta.env.DEV) {
      console.info('[lenslet] API BASE:', apiBase() || '(same-origin)')
    }
  } catch {}
}
