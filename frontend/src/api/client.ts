import { fetchJSON, fetchBlob } from '../lib/fetcher'
import { isDerivedMetricKey } from '../lib/metrics'
import { metricSortKeys } from '../lib/sort'
import { mediaRequests } from './media'
import { runWithRequestBudget, resetBrowseRequestBudgetForTests } from './requestBudget'
import type {
  BrowseFolderPayload,
  BrowseQueryRequest,
  BrowseQueryResponse,
  BrowseFacetsPayload,
  BrowseFolderPathsPayload,
  BrowseFieldCapabilitiesPayload,
  BrowseItemPayload,
  Sidecar,
  SidecarMutationResponse,
  SidecarPatch,
  RefreshResponse,
  BrowseSearchResultsPayload,
  ImageMetadataResponse,
  ExportComparisonRequest,
  SavedView,
  ViewsPayload,
  HealthResponse,
  EmbeddingsResponse,
  EmbeddingSearchRequest,
  EmbeddingSearchResponse,
  PresenceEvent,
  ItemUpdatedEvent,
  MetricsUpdatedEvent,
  LabelPersistenceState,
  TableSourceColumnsPayload,
  TableSourceRefreshPayload,
} from '../lib/types'
import { notifyWorkspaceChanged } from '../lib/workspace'
import { apiUrl, workspaceResourceUrl } from './base'

export { cancelBrowseRequests } from './requestBudget'
export type { HoverPreviewRequest, FullFilePrefetchContext } from './media'

const CLIENT_ID_SESSION_KEY = 'lenslet.client_id.session'
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30_000
const RECONNECT_MAX_ATTEMPTS = 5

let cachedClientId: string | null = null
let eventCursor: { id: number; epoch?: string } | null = null
let idempotencyCounter = 0

let reconnectTimer: number | null = null
let reconnectAttempt = 0
let reconnectEnabled = true
let pollingEnabled = false

function canUseEventSource(): boolean {
  return typeof window !== 'undefined' && typeof EventSource !== 'undefined'
}

// Query ownership follows a tab. When session storage is unavailable,
// keep the same random ID in memory for the lifetime of the page.
export function ensureClientId(): string {
  if (cachedClientId) return cachedClientId
  try {
    cachedClientId = globalThis.window?.sessionStorage?.getItem(CLIENT_ID_SESSION_KEY) ?? null
  } catch { /* storage can be disabled */ }
  if (!cachedClientId) {
    cachedClientId = globalThis.crypto?.randomUUID?.()
      ?? `client_${Math.random().toString(36).slice(2, 10)}_${Date.now()}`
    try {
      globalThis.window?.sessionStorage?.setItem(CLIENT_ID_SESSION_KEY, cachedClientId)
    } catch { /* the in-memory ID still owns this session */ }
  }
  return cachedClientId
}

export function makeIdempotencyKey(prefix = 'lenslet'): string {
  idempotencyCounter += 1
  const nonce = globalThis.crypto?.randomUUID?.()
    ?? `nonce_${Math.random().toString(36).slice(2, 10)}_${Date.now()}_${idempotencyCounter}`
  return `${prefix}:${ensureClientId()}:${nonce}`
}

function buildEventsUrl(): string {
  const url = new URL(workspaceResourceUrl('/events'), window.location.origin)
  if (eventCursor !== null) {
    url.searchParams.set('last_event_id', String(eventCursor.id))
    if (eventCursor.epoch) url.searchParams.set('epoch', eventCursor.epoch)
  }
  return url.toString()
}

function parseEventData<T>(raw: string): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export type ConnectionStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'offline'
export type SyncEvent =
  | { type: 'sync-required'; id: number | null; data: { epoch: string } }
  | { type: 'item-updated'; id: number | null; data: ItemUpdatedEvent }
  | { type: 'metrics-updated'; id: number | null; data: MetricsUpdatedEvent }
  | { type: 'persistence'; id: number | null; data: LabelPersistenceState }
  | { type: 'presence'; id: number | null; data: PresenceEvent }
  | { type: 'table-source'; id: number | null; data: TableSourceRefreshPayload }
  | { type: 'views-updated'; id: number | null; data: { state: 'current' } }

export type PresenceSessionResponse = PresenceEvent & {
  client_id: string
  lease_id: string
}

export type PresenceMoveResponse = {
  client_id: string
  lease_id: string
  from_scope: PresenceEvent
  to_scope: PresenceEvent
}

let eventSource: EventSource | null = null
let connectionStatus: ConnectionStatus = 'idle'
const eventListeners = new Set<(evt: SyncEvent) => void>()
const statusListeners = new Set<(status: ConnectionStatus) => void>()
const pollingListeners = new Set<(enabled: boolean) => void>()
const healthRefreshListeners = new Set<() => void>()

function notifyStatus(next: ConnectionStatus) {
  connectionStatus = next
  for (const listener of statusListeners) listener(next)
}

function notifyPolling(next: boolean) {
  if (pollingEnabled === next) return
  pollingEnabled = next
  for (const listener of pollingListeners) listener(next)
}

function clearReconnectTimer() {
  if (reconnectTimer == null) return
  window.clearTimeout(reconnectTimer)
  reconnectTimer = null
}

function resetReconnect() {
  reconnectAttempt = 0
  clearReconnectTimer()
}

function scheduleReconnect(): void {
  if (!reconnectEnabled || reconnectTimer != null) return
  reconnectAttempt += 1
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** (reconnectAttempt - 1), RECONNECT_MAX_MS)
  if (reconnectAttempt >= RECONNECT_MAX_ATTEMPTS) {
    notifyStatus('offline')
    notifyPolling(true)
  } else {
    notifyStatus('reconnecting')
  }
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null
    openEventSource()
  }, delay)
}

function openEventSource(): void {
  if (!reconnectEnabled || !canUseEventSource()) return
  if (eventSource && eventSource.readyState === EventSource.CLOSED) {
    eventSource.close()
    eventSource = null
  }
  if (eventSource) return
  notifyStatus(reconnectAttempt > 0 ? 'reconnecting' : 'connecting')
  const es = new EventSource(buildEventsUrl())
  eventSource = es

  const handle = (type: SyncEvent['type']) => (evt: MessageEvent) => {
    if (eventSource !== es) return
    const data = parseEventData(evt.data)
    if (!data) return
    const rawId = evt.lastEventId ? Number(evt.lastEventId) : null
    const id = rawId != null && Number.isFinite(rawId) ? rawId : null
    const event = { type, id, data } as SyncEvent
    if (id !== null && eventCursor) {
      eventCursor.id = id
      if (event.type === 'sync-required') eventCursor.epoch = event.data.epoch
    }
    for (const listener of eventListeners) listener(event)
  }

  const types: SyncEvent['type'][] = [
    'sync-required', 'item-updated', 'metrics-updated', 'persistence', 'presence', 'table-source', 'views-updated',
  ]
  for (const type of types) es.addEventListener(type, handle(type))
  es.addEventListener('workspace-changed', () => {
    if (eventSource === es) notifyWorkspaceChanged()
  })

  es.onopen = () => {
    if (eventSource !== es) return
    resetReconnect()
    notifyPolling(false)
    notifyStatus('live')
  }
  es.onerror = () => {
    if (eventSource !== es) return
    es.close()
    eventSource = null
    scheduleReconnect()
  }
}

export function connectEvents(initialEventId: number, epoch?: string): void {
  // Only this page knows which events were reflected in its first reads.
  eventCursor ??= { id: initialEventId, epoch }
  reconnectEnabled = true
  if (!canUseEventSource()) return
  clearReconnectTimer()
  openEventSource()
}

export function disconnectEvents(): void {
  reconnectEnabled = false
  resetReconnect()
  eventSource?.close()
  eventSource = null
  notifyPolling(false)
  notifyStatus('offline')
}

export function subscribeEvents(listener: (evt: SyncEvent) => void): () => void {
  eventListeners.add(listener)
  return () => eventListeners.delete(listener)
}

export function subscribeEventStatus(listener: (status: ConnectionStatus) => void): () => void {
  statusListeners.add(listener)
  listener(connectionStatus)
  return () => statusListeners.delete(listener)
}

export function subscribePollingStatus(listener: (enabled: boolean) => void): () => void {
  pollingListeners.add(listener)
  listener(pollingEnabled)
  return () => pollingListeners.delete(listener)
}

export function requestHealthRefresh(): void {
  for (const listener of healthRefreshListeners) listener()
}

export function subscribeHealthRefresh(listener: () => void): () => void {
  healthRefreshListeners.add(listener)
  return () => healthRefreshListeners.delete(listener)
}

export function getPollingStatus(): boolean {
  return pollingEnabled
}

export function getEventStatus(): ConnectionStatus {
  return connectionStatus
}

export function __resetClientStateForTests(): void {
  cachedClientId = null
  eventCursor = null
  idempotencyCounter = 0
  resetReconnect()
  reconnectEnabled = true
  notifyPolling(false)
  eventListeners.clear()
  statusListeners.clear()
  pollingListeners.clear()
  healthRefreshListeners.clear()
  eventSource?.close()
  eventSource = null
  connectionStatus = 'idle'
  resetBrowseRequestBudgetForTests()
}

function postPresenceKeepalive(path: string, payload: unknown): boolean {
  const body = JSON.stringify(payload)
  const url = workspaceResourceUrl(path)

  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const queued = navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))
      if (queued) return true
    } catch {
      // Ignore beacon failures and try keepalive fetch fallback.
    }
  }

  if (typeof fetch !== 'function') return false
  try {
    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {})
    return true
  } catch {
    return false
  }
}

export function dispatchPresenceLeave(galleryId: string, leaseId: string, pendingGallery?: string | null): boolean {
  return postPresenceKeepalive('/presence/leave', {
    gallery_id: galleryId,
    lease_id: leaseId,
    pending_gallery_id: pendingGallery && pendingGallery !== galleryId ? pendingGallery : undefined,
  })
}

function jsonPost(payload: unknown, signal?: AbortSignal) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal }
}

function postJSON<T>(path: string, payload: unknown): Promise<T> {
  return fetchJSON<T>(apiUrl(path), jsonPost(payload)).promise
}

function readItem<T>(endpoint: string, path: string, signal?: AbortSignal): Promise<T> {
  return fetchJSON<T>(apiUrl(`${endpoint}?path=${encodeURIComponent(path)}`), {
    signal, scope: 'image-column',
  }).promise
}

type FolderPriority = 'demand' | 'visible'

export type GetFolderOptions = {
  recursive?: boolean
  countOnly?: boolean
  offset?: number
  limit?: number
  signal?: AbortSignal
  priority?: FolderPriority
}

export type ApiRequestOptions = {
  signal?: AbortSignal
  queryRevision?: number
  analysisChannel?: AnalysisOwnershipChannel
}

export type AnalysisOwnershipChannel = 'browse' | 'metrics-population' | 'rating-options' | 'folder-export'

function analysisOwnershipHeaders(
  queryRevision = 0,
  channel: AnalysisOwnershipChannel = 'browse',
): Record<string, string> {
  const clientSession = ensureClientId()
  return {
    'X-Lenslet-Client-Session': channel === 'browse'
      ? clientSession
      : `${clientSession}:${channel}`,
    'X-Lenslet-Query-Revision': String(queryRevision),
  }
}

export function buildFolderQuery(path: string, options?: GetFolderOptions): string {
  const params = new URLSearchParams({ path })
  if (options?.recursive) params.set('recursive', '1')
  if (options?.countOnly) params.set('count_only', '1')
  if (options?.offset !== undefined) params.set('offset', String(options.offset))
  if (options?.limit !== undefined) params.set('limit', String(options.limit))
  return params.toString()
}

// Abort queued pages as well as active fetches, releasing the shared folder budget.
function folderRequest<T>(task: ReturnType<typeof runWithRequestBudget<T>>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task.promise
  const abortTask = () => task.abort?.()
  if (signal.aborted) {
    abortTask()
    return task.promise
  }
  signal.addEventListener('abort', abortTask, { once: true })
  return task.promise.finally(() => signal.removeEventListener('abort', abortTask))
}

function getFolder(path: string, options?: GetFolderOptions) {
  const task = runWithRequestBudget('folders', () =>
    fetchJSON<BrowseFolderPayload>(apiUrl(`/folders?${buildFolderQuery(path, options)}`), {
      scope: 'image-column', signal: options?.signal,
    }),
    options?.priority,
  )
  return folderRequest(task, options?.signal)
}

type QueryOptions = ApiRequestOptions & { priority?: FolderPriority }

function runAnalysis<T>(endpoint: 'folders' | 'facets', body: BrowseQueryRequest, options?: QueryOptions) {
  const path = endpoint === 'folders' ? '/folders/query' : '/folders/facets'
  const task = runWithRequestBudget(endpoint, () => {
    const request = jsonPost(body, options?.signal)
    const ownership = analysisOwnershipHeaders(options?.queryRevision, options?.analysisChannel)
    return fetchJSON<T>(apiUrl(path), {
      ...request, scope: 'image-column', headers: { ...request.headers, ...ownership },
    })
  }, options?.priority)
  return folderRequest(task, options?.signal)
}

export const api = {
  ...mediaRequests,
  getFolder,

  getFolderCount: (path: string) =>
    getFolder(path, { recursive: true, countOnly: true, priority: 'visible' })
      .then(folder => folder.total_items ?? folder.items.length),

  getFolderFields: (path: string) => {
    const params = buildFolderQuery(path, { recursive: true })
    return runWithRequestBudget('folders', () =>
      fetchJSON<BrowseFieldCapabilitiesPayload>(apiUrl(`/folders/fields?${params}`), { scope: 'image-column' }),
    ).promise
  },

  getFolderFacets: (path: string, options?: Pick<GetFolderOptions, 'recursive'>): Promise<BrowseFacetsPayload> => {
    const facetOptions = { recursive: options?.recursive ?? true }
    return runWithRequestBudget('folders', () =>
      fetchJSON<BrowseFacetsPayload>(apiUrl(`/folders/facets?${buildFolderQuery(path, facetOptions)}`), {
        scope: 'image-column',
        headers: analysisOwnershipHeaders(),
      }),
    ).promise
  },

  queryFolderFacets: (body: BrowseQueryRequest, options?: ApiRequestOptions) =>
    runAnalysis<BrowseFacetsPayload>('facets', body, options),

  queryFolder: (body: BrowseQueryRequest, options?: QueryOptions) => {
    return runAnalysis<BrowseQueryResponse>('folders', body, options).then(page => {
      // Scored pages are sparse. Only the server's confirmed projection
      // can distinguish an absent value from a field we haven't read.
      const score = page.derived_metric_status
      const order = metricSortKeys(body.sort).filter(key => !isDerivedMetricKey(key))
      if (score?.status === 'applied' && score.key) order.push(score.key)
      for (const key of order) {
        if (!key || !body.projection.metric_keys.includes(key) || !page.metric_keys.includes(key)) continue
        for (const item of page.items) {
          if (!Object.prototype.hasOwnProperty.call(item.metrics ?? {}, key)) {
            item.metrics = { ...item.metrics, [key]: null }
          }
        }
      }
      return page
    })
  },

  getFolderPaths: () =>
    fetchJSON<BrowseFolderPathsPayload>(apiUrl('/folders/paths'), { scope: 'image-column' }).promise,

  search: (q: string, path: string): Promise<BrowseSearchResultsPayload> => {
    const params = new URLSearchParams()
    if (q) params.set('q', q)
    if (path) params.set('path', path)
    return fetchJSON<BrowseSearchResultsPayload>(apiUrl(`/search?${params}`), { scope: 'image-column' }).promise
  },

  getEmbeddings: () => fetchJSON<EmbeddingsResponse>(apiUrl('/embeddings')).promise,

  searchEmbeddings: (body: EmbeddingSearchRequest, signal?: AbortSignal) =>
    fetchJSON<EmbeddingSearchResponse>(apiUrl('/embeddings/search'), {
      ...jsonPost(body, signal), scope: 'image-column',
    }).promise,

  refreshFolder: (path: string): Promise<RefreshResponse> => {
    const params = new URLSearchParams({ path })
    return fetchJSON<RefreshResponse>(apiUrl(`/refresh?${params}`), {
      method: 'POST',
    }).promise
  },

  getSidecar: (path: string, signal?: AbortSignal) => readItem<Sidecar>('/item', path, signal),
  getItemDetail: (path: string, signal?: AbortSignal) => readItem<BrowseItemPayload>('/item/detail', path, signal),
  getMetadata: (path: string, signal?: AbortSignal) => readItem<ImageMetadataResponse>('/metadata', path, signal),

  // Patch writes use If-Match plus idempotency keys so retries do not double-apply edits.
  patchSidecar: (
    path: string,
    body: SidecarPatch,
    opts?: {
      signal?: AbortSignal
      idempotencyKey?: string
      ifMatch?: number
      publication?: string | null
      before?: Pick<BrowseItemPayload, 'notes' | 'star' | 'tags'>
    }
  ): Promise<SidecarMutationResponse> => {
    const idempotencyKey = opts?.idempotencyKey ?? makeIdempotencyKey('patch')
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    }
    if (opts?.ifMatch != null) headers['If-Match'] = String(opts.ifMatch)
    if (opts?.publication) headers['X-Lenslet-Image-Publication'] = opts.publication
    return fetchJSON<SidecarMutationResponse>(apiUrl(`/item?path=${encodeURIComponent(path)}`), {
      method: 'PATCH',
      scope: 'image-column',
      signal: opts?.signal,
      headers,
      body: JSON.stringify({ ...body, before: opts?.before }),
    }).promise
  },

  getSyncState: () => fetchJSON<LabelPersistenceState>(apiUrl('/sync/state')).promise,
  getHealth: () => fetchJSON<HealthResponse>(apiUrl('/health')).promise,

  getTableSourceColumns: (signal?: AbortSignal) =>
    fetchJSON<TableSourceColumnsPayload>(apiUrl('/table/source-columns'), { signal }).promise,

  switchTableSourceColumn: (sourceColumn: string) =>
    postJSON<TableSourceColumnsPayload>('/table/source-column', { source_column: sourceColumn }),

  joinPresence: (galleryId: string, leaseId?: string): Promise<PresenceSessionResponse> => {
    return postJSON<PresenceSessionResponse>('/presence/join', {
      gallery_id: galleryId,
      lease_id: leaseId,
    })
  },

  movePresence: (
    fromGalleryId: string,
    toGalleryId: string,
    leaseId: string,
  ): Promise<PresenceMoveResponse> => {
    return postJSON<PresenceMoveResponse>('/presence/move', {
      from_gallery_id: fromGalleryId,
      to_gallery_id: toGalleryId,
      lease_id: leaseId,
    })
  },

  getOriginalsArchive: async (paths: string[], signal: AbortSignal): Promise<Blob> => {
    const archive = await fetchBlob(apiUrl('/file/archive'), jsonPost({ paths }, signal)).promise
    if (!archive.size || archive.type !== 'application/zip') throw new Error('Invalid archive response')
    return archive
  },

  exportComparison: (body: ExportComparisonRequest, options?: Pick<ApiRequestOptions, 'signal'>) =>
    fetchBlob(apiUrl('/export-comparison'), jsonPost(body, options?.signal)).promise,

  getViews: (signal?: AbortSignal) => fetchJSON<ViewsPayload>(apiUrl('/views'), { signal }).promise,
  createView: (payload: SavedView) => postJSON<ViewsPayload>('/views', payload),
}
