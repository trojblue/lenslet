import { fetchJSON, fetchBlob, isCompactThumbnail, isNoStoreBlob } from '../lib/fetcher'
import { isDerivedMetricKey } from '../lib/metrics'
import { metricSortKeys } from '../lib/sort'
import { fileCache, previewCache, thumbCache } from '../lib/blobCache'
import type { BrowseEndpoint, RequestPriority } from '../lib/browseHotpath'
import type { PreviewSize } from '../lib/previewSize'
import {
  cancelBrowseRequests as cancelBudgetedBrowseRequests,
  getBrowseRequestBudgetSnapshot,
  runWithRequestBudget,
  resetBrowseRequestBudgetForTests,
} from './requestBudget'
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

const MAX_PREFETCH_SIZE = 40 * 1024 * 1024
const THUMB_PREFETCH_MAX_QUEUED = 256
// Allow the remote source's 30s read timeout plus connection and decode time.
const PREVIEW_TIMEOUT_MS = 40_000
export type FullFilePrefetchContext = 'viewer' | 'compare'
export type HoverPreviewRequest = {
  promise: Promise<Blob>
  abort?: () => void
  claimForViewer?: () => void
}

function isFullFilePrefetchContext(value: unknown): value is FullFilePrefetchContext {
  return value === 'viewer' || value === 'compare'
}

function thumbUrl(path: string, compact: boolean): string {
  return apiUrl(`/thumb?path=${encodeURIComponent(path)}${compact ? '&compact=1' : ''}`)
}

function fileUrl(path: string): string {
  return apiUrl(`/file?path=${encodeURIComponent(path)}`)
}

const CLIENT_ID_SESSION_KEY = 'lenslet.client_id.session'
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30_000
const RECONNECT_MAX_ATTEMPTS = 5
const FALLBACK_POLLING_ENABLED = true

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

function safeStorageGet(storage: Storage | null, key: string): string | null {
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeStorageSet(storage: Storage | null, key: string, value: string): void {
  if (!storage) return
  try {
    storage.setItem(key, value)
  } catch {
    // Ignore persistence errors
  }
}

function buildFingerprintSeed(): string {
  if (typeof navigator === 'undefined') return 'server'
  const ua = navigator.userAgent || ''
  const lang = navigator.language || ''
  const platform = navigator.platform || ''
  const tz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone || '' : ''
  const screenInfo = typeof screen !== 'undefined'
    ? `${screen.width}x${screen.height}x${screen.colorDepth}`
    : ''
  return [ua, lang, platform, tz, screenInfo].join('|')
}

function hashFingerprint(seed: string): string {
  // Simple FNV-1a 32-bit hash for stable, non-crypto IDs.
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = (hash * 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return `client_${Math.random().toString(36).slice(2, 10)}_${Date.now()}`
}

function cacheClientId(clientId: string): string {
  cachedClientId = clientId
  return clientId
}

function getSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

export function ensureClientId(): string {
  if (cachedClientId) return cachedClientId
  const session = getSessionStorage()

  const sessionClientId = safeStorageGet(session, CLIENT_ID_SESSION_KEY)
  if (sessionClientId) {
    return cacheClientId(sessionClientId)
  }

  if (session) {
    const nextSessionClientId = generateClientId()
    safeStorageSet(session, CLIENT_ID_SESSION_KEY, nextSessionClientId)
    return cacheClientId(nextSessionClientId)
  }

  const fallback = `fp_${hashFingerprint(buildFingerprintSeed())}_${Math.random().toString(36).slice(2, 8)}`
  return cacheClientId(fallback)
}

export function makeIdempotencyKey(prefix = 'lenslet'): string {
  idempotencyCounter += 1
  const nonce = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `nonce_${Math.random().toString(36).slice(2, 10)}_${Date.now()}_${idempotencyCounter}`
  return `${prefix}:${ensureClientId()}:${nonce}`
}

function buildEventsUrl(): string {
  if (typeof window === 'undefined') return apiUrl('/events')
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
  for (const listener of statusListeners) {
    listener(next)
  }
}

function notifyPolling(next: boolean) {
  if (pollingEnabled === next) return
  pollingEnabled = next
  for (const listener of pollingListeners) {
    listener(next)
  }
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
  const delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt - 1), RECONNECT_MAX_MS)
  if (reconnectAttempt >= RECONNECT_MAX_ATTEMPTS) {
    notifyStatus('offline')
    if (FALLBACK_POLLING_ENABLED) {
      notifyPolling(true)
    }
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
  if (reconnectAttempt > 0) {
    notifyStatus('reconnecting')
  } else {
    notifyStatus('connecting')
  }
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

  es.addEventListener('sync-required', handle('sync-required'))
  es.addEventListener('item-updated', handle('item-updated'))
  es.addEventListener('metrics-updated', handle('metrics-updated'))
  es.addEventListener('persistence', handle('persistence'))
  es.addEventListener('presence', handle('presence'))
  es.addEventListener('table-source', handle('table-source'))
  es.addEventListener('views-updated', handle('views-updated'))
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
  clearReconnectTimer()
  reconnectAttempt = 0
  if (eventSource) {
    eventSource.close()
    eventSource = null
  }
  notifyPolling(false)
  notifyStatus('offline')
}

export function subscribeEvents(listener: (evt: SyncEvent) => void): () => void {
  eventListeners.add(listener)
  return () => {
    eventListeners.delete(listener)
  }
}

export function subscribeEventStatus(listener: (status: ConnectionStatus) => void): () => void {
  statusListeners.add(listener)
  listener(connectionStatus)
  return () => {
    statusListeners.delete(listener)
  }
}

export function subscribePollingStatus(listener: (enabled: boolean) => void): () => void {
  pollingListeners.add(listener)
  listener(pollingEnabled)
  return () => {
    pollingListeners.delete(listener)
  }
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
  clearReconnectTimer()
  reconnectAttempt = 0
  reconnectEnabled = true
  notifyPolling(false)
  eventListeners.clear()
  statusListeners.clear()
  pollingListeners.clear()
  healthRefreshListeners.clear()
  if (eventSource) {
    eventSource.close()
    eventSource = null
  }
  connectionStatus = 'idle'
  resetBrowseRequestBudgetForTests()
}

export function cancelBrowseRequests(endpoints?: readonly BrowseEndpoint[]): void {
  cancelBudgetedBrowseRequests(endpoints)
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

function postPresenceJSON<TResponse>(path: string, payload: unknown): Promise<TResponse> {
  return fetchJSON<TResponse>(apiUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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

function folderPayloadCount(folder: BrowseFolderPayload): number {
  return folder.total_items ?? folder.items.length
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

function fetchThumbnail(path: string, intent?: RequestPriority | 'idle', compact = false) {
  return runWithRequestBudget('thumb', priority => {
    const url = thumbUrl(path, compact)
    // Only grid cells supply an explicit priority. A queued neighbor can
    // become the keyboard destination before its transfer starts.
    const focused = intent !== undefined && intent !== 'idle' && priority === 'demand'
      && typeof window !== 'undefined' && new URL(url, window.location.origin).origin === window.location.origin
    return fetchBlob(url, {
      timeoutMs: PREVIEW_TIMEOUT_MS,
      priority: intent === 'idle' ? 'low' : 'auto',
      ...(focused && { mode: 'same-origin', headers: { 'x-lenslet-focus': '1' } }),
    })
  }, intent === 'idle' ? 'prefetch' : intent)
}

// Share the active transfer, even if a resize changes the fit. A later
// large view can replace a compact copy, never the other way around.
const compactPreviews = new WeakSet<Blob>()

function fetchPreview(path: string, priority: RequestPriority, size: PreviewSize) {
  const edge = size === 'compact' ? '&edge=1280' : ''
  const url = apiUrl(`/preview?path=${encodeURIComponent(path)}${edge}`)
  const read = runWithRequestBudget('file', () => fetchBlob(url, {
    timeoutMs: PREVIEW_TIMEOUT_MS,
    redirect: 'error',
    headers: priority === 'prefetch' ? { 'x-lenslet-prefetch': 'viewer' } : undefined,
  }), priority)
  if (!edge) return read
  return { ...read, promise: read.promise.then(blob => {
    compactPreviews.add(blob)
    return blob
  }) }
}

function getPreview(path: string, signal?: AbortSignal, size: PreviewSize = 'standard'): Promise<Blob> {
  if (!signal?.aborted) previewCache.prioritize(path)
  return previewCache.getOrFetch(path, () => fetchPreview(path, 'demand', size), {
    signal, acceptCached: size === 'standard' ? blob => !compactPreviews.has(blob) : undefined,
  })
}

export const api = {
  getFolder: (path: string, options?: GetFolderOptions): Promise<BrowseFolderPayload> => {
    const task = runWithRequestBudget('folders', () =>
      fetchJSON<BrowseFolderPayload>(apiUrl(`/folders?${buildFolderQuery(path, options)}`), {
        signal: options?.signal,
        scope: 'image-column',
      }),
      options?.priority,
    )
    return folderRequest(task, options?.signal)
  },

  getFolderCount: (path: string): Promise<number> => {
    return runWithRequestBudget('folders', () =>
      fetchJSON<BrowseFolderPayload>(
        apiUrl(`/folders?${buildFolderQuery(path, { recursive: true, countOnly: true })}`),
        { scope: 'image-column' },
      ),
      'visible',
    ).promise.then(folderPayloadCount)
  },

  getFolderFields: (path: string): Promise<BrowseFieldCapabilitiesPayload> => {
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

  queryFolderFacets: (body: BrowseQueryRequest, options?: ApiRequestOptions): Promise<BrowseFacetsPayload> => {
    const task = runWithRequestBudget('facets', () =>
      fetchJSON<BrowseFacetsPayload>(apiUrl('/folders/facets'), {
        scope: 'image-column',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...analysisOwnershipHeaders(options?.queryRevision, options?.analysisChannel),
        },
        body: JSON.stringify(body),
        signal: options?.signal,
      }),
    )
    return folderRequest(task, options?.signal)
  },

  queryFolder: (
    body: BrowseQueryRequest,
    options?: ApiRequestOptions & { priority?: FolderPriority },
  ): Promise<BrowseQueryResponse> => {
    const task = runWithRequestBudget('folders', () =>
      fetchJSON<BrowseQueryResponse>(apiUrl('/folders/query'), {
        scope: 'image-column',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...analysisOwnershipHeaders(options?.queryRevision, options?.analysisChannel),
        },
        body: JSON.stringify(body),
        signal: options?.signal,
      }),
      options?.priority,
    )
    return folderRequest(task, options?.signal).then(page => {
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

  getFolderPaths: (): Promise<BrowseFolderPathsPayload> => {
    return fetchJSON<BrowseFolderPathsPayload>(apiUrl('/folders/paths'), { scope: 'image-column' }).promise
  },

  search: (q: string, path: string): Promise<BrowseSearchResultsPayload> => {
    const params = new URLSearchParams()
    if (q) params.set('q', q)
    if (path) params.set('path', path)
    return fetchJSON<BrowseSearchResultsPayload>(apiUrl(`/search?${params}`), { scope: 'image-column' }).promise
  },

  getEmbeddings: (): Promise<EmbeddingsResponse> => {
    return fetchJSON<EmbeddingsResponse>(apiUrl('/embeddings')).promise
  },

  searchEmbeddings: (body: EmbeddingSearchRequest, signal?: AbortSignal): Promise<EmbeddingSearchResponse> => {
    return fetchJSON<EmbeddingSearchResponse>(apiUrl('/embeddings/search'), {
      scope: 'image-column',
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).promise
  },

  refreshFolder: (path: string): Promise<RefreshResponse> => {
    const params = new URLSearchParams({ path })
    return fetchJSON<RefreshResponse>(apiUrl(`/refresh?${params}`), {
      method: 'POST',
    }).promise
  },

  getSidecar: (path: string, signal?: AbortSignal): Promise<Sidecar> => {
    return fetchJSON<Sidecar>(apiUrl(`/item?path=${encodeURIComponent(path)}`), {
      signal, scope: 'image-column',
    }).promise
  },

  getSyncState: (): Promise<LabelPersistenceState> => {
    return fetchJSON<LabelPersistenceState>(apiUrl('/sync/state')).promise
  },

  getItemDetail: (path: string, signal?: AbortSignal): Promise<BrowseItemPayload> => {
    return fetchJSON<BrowseItemPayload>(
      apiUrl(`/item/detail?path=${encodeURIComponent(path)}`),
      { signal, scope: 'image-column' },
    ).promise
  },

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

  getMetadata: (path: string, signal?: AbortSignal): Promise<ImageMetadataResponse> => {
    return fetchJSON<ImageMetadataResponse>(apiUrl(`/metadata?path=${encodeURIComponent(path)}`), {
      signal, scope: 'image-column',
    }).promise
  },

  putSidecar: (path: string, body: Sidecar): Promise<Sidecar> => {
    return fetchJSON<Sidecar>(apiUrl(`/item?path=${encodeURIComponent(path)}`), {
      method: 'PUT',
      scope: 'image-column',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }).promise
  },

  getHealth: (): Promise<HealthResponse> => {
    return fetchJSON<HealthResponse>(apiUrl('/health')).promise
  },

  getTableSourceColumns: (signal?: AbortSignal): Promise<TableSourceColumnsPayload> => {
    return fetchJSON<TableSourceColumnsPayload>(apiUrl('/table/source-columns'), { signal }).promise
  },

  switchTableSourceColumn: (sourceColumn: string): Promise<TableSourceColumnsPayload> => {
    return fetchJSON<TableSourceColumnsPayload>(apiUrl('/table/source-column'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_column: sourceColumn }),
    }).promise
  },

  joinPresence: (galleryId: string, leaseId?: string): Promise<PresenceSessionResponse> => {
    return postPresenceJSON<PresenceSessionResponse>('/presence/join', {
      gallery_id: galleryId,
      lease_id: leaseId,
    })
  },

  movePresence: (
    fromGalleryId: string,
    toGalleryId: string,
    leaseId: string,
  ): Promise<PresenceMoveResponse> => {
    return postPresenceJSON<PresenceMoveResponse>('/presence/move', {
      from_gallery_id: fromGalleryId,
      to_gallery_id: toGalleryId,
      lease_id: leaseId,
    })
  },

  getThumb: (
    path: string, signal?: AbortSignal, gridPriority?: RequestPriority, size?: 'compact' | 'standard',
  ): Promise<Blob> => {
    if ((gridPriority ?? 'demand') === 'demand' && !signal?.aborted) thumbCache.prioritize(path)
    return thumbCache.getOrFetch(path, () => fetchThumbnail(path, gridPriority, size === 'compact'), {
      signal, acceptCached: size === 'standard' ? blob => !isCompactThumbnail(blob) : undefined,
    })
  },

  getPreview,

  prefetchPreview: (path: string, signal?: AbortSignal, size: PreviewSize = 'standard'): Promise<void> =>
    previewCache.prefetch(path, () => fetchPreview(path, 'prefetch', size), { signal }),

  // An unused hover must never displace a downloaded original.
  getHoverPreview: (path: string, preview?: PreviewSize): HoverPreviewRequest => {
    if (preview) {
      const request = new AbortController()
      return { promise: getPreview(path, request.signal, preview), abort: () => request.abort() }
    }
    const cached = fileCache.get(path)
    if (cached) return { promise: Promise.resolve(cached) }
    const transfer = runWithRequestBudget('file', () => fetchBlob(fileUrl(path)))
    const hover = new AbortController()
    let claimed = false
    let reusable = true
    return {
      promise: transfer.promise.then(blob => {
        // A restricted response can serve overlapping readers only.
        reusable = !isNoStoreBlob(blob)
        return blob
      }),
      claimForViewer() {
        if (claimed || !reusable) return
        // Only activation offers the live transfer to the viewer. The cache
        // owns cancellation once it accepts, even as the hover disappears.
        void fileCache.getOrFetch(path, () => {
          claimed = true
          return transfer
        }, { signal: hover.signal, handoff: true }).catch(() => {})
      },
      abort() {
        hover.abort()
        if (!claimed) transfer.abort?.()
      },
    }
  },

  prefetchThumb: async (path: string, signal?: AbortSignal, compact = false): Promise<void> => {
    const budget = getBrowseRequestBudgetSnapshot()
    if (budget.queued.thumb >= THUMB_PREFETCH_MAX_QUEUED) return
    await thumbCache.prefetch(path, () => fetchThumbnail(path, 'idle', compact), { signal })
  },

  getFile: (path: string, signal?: AbortSignal): Promise<Blob> => {
    if (!signal?.aborted) fileCache.prioritize(path)
    return fileCache.getOrFetch(
      path,
      () => runWithRequestBudget('file', () => fetchBlob(fileUrl(path))),
      { signal },
    )
  },

  getOriginalsArchive: async (paths: string[], signal: AbortSignal): Promise<Blob> => {
    const archive = await fetchBlob(apiUrl('/file/archive'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
      signal,
    }).promise
    if (!archive.size || archive.type !== 'application/zip') throw new Error('Invalid archive response')
    return archive
  },

  exportComparison: (body: ExportComparisonRequest, options?: Pick<ApiRequestOptions, 'signal'>): Promise<Blob> => {
    return fetchBlob(apiUrl('/export-comparison'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: options?.signal,
    }).promise
  },

  // Viewer checks reported bytes before scheduling neighbors. The cache
  // limit below also checks the actual blob size after a transfer.
  prefetchFile: async (path: string, context: FullFilePrefetchContext, signal?: AbortSignal): Promise<void> => {
    if (!isFullFilePrefetchContext(context)) return
    await fileCache.prefetch(
      path,
      () => runWithRequestBudget(
        'file',
        () => fetchBlob(fileUrl(path), { headers: { 'x-lenslet-prefetch': context } }),
        context === 'viewer' ? 'prefetch' : 'demand',
      ),
      { cacheLimit: MAX_PREFETCH_SIZE, signal },
    )
  },

  getViews: (signal?: AbortSignal): Promise<ViewsPayload> => {
    return fetchJSON<ViewsPayload>(apiUrl('/views'), { signal }).promise
  },

  createView: (payload: SavedView): Promise<ViewsPayload> => {
    return fetchJSON<ViewsPayload>(apiUrl('/views'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).promise
  },
}
