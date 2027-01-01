import { fileCache, previewCache, thumbCache } from '../lib/blobCache'
import type { RequestPriority } from '../lib/browseHotpath'
import { fetchBlob, isCompactThumbnail, isNoStoreBlob, reusablePreviewPixels } from '../lib/fetcher'
import type { PreviewSize } from '../lib/previewSize'
import { apiUrl } from './base'
import { getBrowseRequestBudgetSnapshot, runWithRequestBudget } from './requestBudget'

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

export function thumbnailPreview(path: string, size: PreviewSize) {
  const blob = previewCache.get(path)
  if (!blob || (size === 'standard' && compactPreviews.has(blob))) return
  const pixels = reusablePreviewPixels(blob)
  if (pixels) return { blob, pixels }
}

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

export const mediaRequests = {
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
}
