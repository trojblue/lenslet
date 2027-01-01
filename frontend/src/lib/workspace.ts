import type { TableLaunchStatusPayload } from './types'

// Even an indexed directory can have a generated source. Pin requests to
// the live publication without using it to identify saved drafts or links.
type ImageSource = Pick<TableLaunchStatusPayload, 'source_column_id' | 'source_publication'> | null

// A tab keeps one workspace for its lifetime. A new server can reuse the same
// address and file paths, so the address alone cannot identify a collection.
type Workspace = {
  id: string
  origin: string
  changed: boolean
  onChange: () => void
  source?: ImageSource
  rejectedColumn?: string
}

let active: Workspace | null = null
const columnListeners = new Set<() => void>()

export type RequestScope = 'workspace' | 'image-column'

export function bindWorkspace(
  id: string, origin: string, onChange: () => void, source?: ImageSource,
) {
  const current = { id, origin, changed: false, onChange, source }
  active = current
  return () => { if (current === active) active = null }
}

export function workspaceId(): string | undefined {
  return active?.id
}

export function imagePublication(): string | null {
  return active?.source?.source_publication ?? null
}

export function setImageSource(source: ImageSource) {
  if (active) active.source = source
}

export function notifyWorkspaceChanged(): void {
  if (!active || active.changed) return
  active.changed = true
  active.onChange()
}

export function subscribeColumnRejection(listener: () => void) {
  columnListeners.add(listener)
  return () => { columnListeners.delete(listener) }
}

export function rejectedImageColumn(): string | null {
  return active?.rejectedColumn ?? null
}

export function confirmImageColumn(column?: string | null): boolean {
  if (!active?.rejectedColumn || active.source?.source_column_id !== column) return false
  active.rejectedColumn = undefined
  columnListeners.forEach(listener => listener())
  return true
}

export function startWorkspaceRequest(
  url: string,
  options: RequestInit,
  scope: RequestScope = 'workspace',
): { response: Promise<Response>; rejectColumn?: () => void } {
  const owner = active
  if (!owner || new URL(url, window.location.href).origin !== owner.origin) {
    return { response: fetch(url, options) }
  }
  if (owner.changed) {
    return { response: Promise.reject(new DOMException('Workspace changed', 'AbortError')) }
  }
  const headers = new Headers(options.headers)
  headers.set('X-Lenslet-Workspace', owner.id)
  const column = scope === 'image-column' && owner.source?.source_column_id
  if (column) headers.set('X-Lenslet-Image-Column', column)
  // A retry carries the publication from its original submission.
  const publication = headers.get('X-Lenslet-Image-Publication') ?? owner.source?.source_publication
  if (scope === 'image-column' && publication && (options.method === 'PATCH' || options.method === 'PUT')) {
    headers.set('X-Lenslet-Image-Publication', publication)
  }
  const response = fetch(url, { ...options, headers })
  if (!column) return { response }
  // A delayed rejection from a previous visit to this same column must
  // never unmount the current editor or commit its draft on blur.
  const rejectColumn = () => {
    if (owner !== active || owner.changed || owner.rejectedColumn || owner.source?.source_column_id !== column) return
    if (publication !== owner.source?.source_publication) return
    owner.rejectedColumn = column
    columnListeners.forEach(listener => listener())
  }
  return { response, rejectColumn }
}
