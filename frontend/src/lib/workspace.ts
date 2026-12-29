// A tab keeps one workspace for its lifetime. A new server can reuse the same
// address and file paths, so the address alone cannot identify a collection.
type Workspace = {
  id: string
  origin: string
  changed: boolean
  onChange: () => void
  imageColumn?: () => string | null
  publication?: string | null
  rejectedColumn?: string
}

let active: Workspace | null = null
const columnListeners = new Set<() => void>()

export type RequestScope = 'workspace' | 'image-column'

export function bindWorkspace(
  id: string, origin: string, onChange: () => void, imageColumn?: Workspace['imageColumn'], publication?: string | null,
) {
  const current = { id, origin, changed: false, onChange, imageColumn, publication }
  active = current
  return () => { if (current === active) active = null }
}

export function workspaceId(): string | undefined {
  return active?.id
}

export function imagePublication(): string | null {
  return active?.publication ?? null
}

export function setImagePublication(publication?: string | null) {
  if (active) active.publication = publication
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
  if (!active?.rejectedColumn || active.imageColumn?.() !== column) return false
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
  const column = scope === 'image-column' && owner.imageColumn?.()
  if (column) headers.set('X-Lenslet-Image-Column', column)
  // A retry carries the publication from its original submission.
  const publication = headers.get('X-Lenslet-Image-Publication') ?? owner.publication
  if (scope === 'image-column' && publication && (options.method === 'PATCH' || options.method === 'PUT')) {
    headers.set('X-Lenslet-Image-Publication', publication)
  }
  const response = fetch(url, { ...options, headers })
  if (!column) return { response }
  // A delayed rejection from a previous visit to this same column must
  // never unmount the current editor or commit its draft on blur.
  const rejectColumn = () => {
    if (owner !== active || owner.changed || owner.rejectedColumn || owner.imageColumn?.() !== column) return
    if (publication !== owner.publication) return
    owner.rejectedColumn = column
    columnListeners.forEach(listener => listener())
  }
  return { response, rejectColumn }
}
