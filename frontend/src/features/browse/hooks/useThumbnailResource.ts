import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { PreparedThumbnails } from './useGridMedia'
import { api } from '../../../api/client'
import { thumbCache } from '../../../lib/blobCache'
import { useLatestRef } from '../../../shared/hooks/useLatestRef'
import type { ThumbnailPriority } from '../model/virtualGridPrefetch'
import type { ThumbnailSize } from '../model/thumbnailSize'
import {
  isAbortMediaError,
  mediaErrorFromUnknown,
  thumbnailDecodeError,
  type MediaResourceError,
} from '../../../lib/mediaResourceState'
import {
  thumbnailObjectUrlCache,
  type ThumbnailObjectUrlLease,
} from '../model/thumbnailObjectUrlCache'

// Changing a row's network priority needn't rerender captions and actions.
export const ThumbnailPriorityContext = createContext<ThumbnailPriority | undefined>(undefined)

type ThumbnailResourceState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; url: string; image?: HTMLImageElement }
  | { status: 'error'; error: MediaResourceError; retry: () => void }

export function useThumbnailResource(
  path: string, priority: ThumbnailPriority | undefined, size: ThumbnailSize,
) {
  const enabled = Boolean(priority)
  const priorityRef = useLatestRef(priority)
  const compact = useLatestRef(size === 'compact')
  const preparedWindow = useContext(PreparedThumbnails)
  const prepared = preparedWindow?.get(path)
  const leaseRef = useRef<ThumbnailObjectUrlLease | null>(null)
  const [state, setState] = useState<ThumbnailResourceState>(() => {
    const existing = thumbnailObjectUrlCache.peekUrl(path)
    return existing
      ? { status: 'ready', url: existing, image: thumbnailObjectUrlCache.peekDecoded(path) }
      : { status: 'idle' }
  })
  const retry = useCallback(() => setState({ status: 'idle' }), [])
  const failure = state.status === 'ready' ? null : thumbnailObjectUrlCache.peekFailure(path)
  const staleError = !prepared && state.status === 'error' && !failure
  const adoptLease = useCallback((lease: ThumbnailObjectUrlLease, image?: HTMLImageElement) => {
    const previous = leaseRef.current
    leaseRef.current = lease
    setState(current => current.status === 'ready' && current.url === lease.url
      ? current : { status: 'ready', url: lease.url, image })
    previous?.release()
  }, [])

  useLayoutEffect(() => {
    if (!prepared) {
      // The refresh may also have evicted a mounted overscan row that
      // wasn't part of the incoming visible window, including a repaired file.
      if (!preparedWindow) return
      const lease = leaseRef.current
      if (staleError || (lease && lease.url !== thumbnailObjectUrlCache.peekUrl(path))) {
        lease?.release()
        leaseRef.current = null
        setState({ status: 'idle' })
      }
      return
    }
    if ('error' in prepared) {
      leaseRef.current?.release()
      leaseRef.current = null
      setState({ status: 'error', error: prepared.error, retry })
      return
    }
    if (leaseRef.current?.url === prepared.image.src) return
    const lease = thumbnailObjectUrlCache.acquireExisting(path)
    if (lease) adoptLease(lease)
  }, [adoptLease, path, prepared, preparedWindow, retry, staleError])

  useLayoutEffect(() => {
    if (state.status !== 'ready' || leaseRef.current) return
    const lease = thumbnailObjectUrlCache.acquireExisting(path)
    if (lease?.url === state.url) {
      leaseRef.current = lease
      return
    }
    lease?.release()
    setState({ status: 'idle' })
  }, [path, state])

  const ready = state.status === 'ready'
  const failed = state.status === 'error' || !!failure || !!(prepared && 'error' in prepared)
  useEffect(() => {
    if (leaseRef.current || !enabled || failed || ready) return

    const existing = thumbnailObjectUrlCache.acquireExisting(path)
    if (existing) {
      adoptLease(existing)
      return
    }

    const request = new AbortController()
    setState({ status: 'loading' })
    api.getThumb(path, request.signal, priorityRef.current, compact.current ? 'compact' : undefined)
      .then((blob) => {
        if (request.signal.aborted) return
        adoptLease(thumbnailObjectUrlCache.acquire(path, blob))
      })
      .catch((error) => {
        if (request.signal.aborted) return
        if (isAbortMediaError(error)) {
          setState({ status: 'idle' })
          return
        }
        const detail = mediaErrorFromUnknown(error, 'Thumbnail failed to load.')
        thumbnailObjectUrlCache.recordFailure(path, detail)
        setState({ status: 'error', error: detail, retry })
      })
    return () => request.abort()
  }, [adoptLease, compact, enabled, failed, path, priorityRef, ready, retry])

  // Let scroll and slider gestures settle before spending bandwidth on
  // sharper pixels. An optional upgrade must never hide a working photo.
  const enlarge = (priority === 'visible' || priority === 'demand') && size === 'standard'
    && state.status === 'ready' && !prepared ? state.url : null
  useEffect(() => {
    if (!enlarge || !thumbnailObjectUrlCache.canEnlarge(path, enlarge)) return
    const request = new AbortController()
    const timer = window.setTimeout(() => {
      void api.getThumb(path, request.signal, 'prefetch', 'standard')
        .then(blob => thumbnailObjectUrlCache.enlarge(path, enlarge, blob, request.signal))
        .then(result => {
          if (!result) return
          if (request.signal.aborted || leaseRef.current?.url !== enlarge) result.lease.release()
          else adoptLease(result.lease, result.image)
        })
        .catch(() => { /* Retry on the next visit. */ })
    }, 250)
    return () => {
      window.clearTimeout(timer)
      request.abort()
    }
  }, [adoptLease, enlarge, path])

  // Change a queued cell's place after joining its request. Keep the
  // subscription and abort signal intact when the viewport or focus moves.
  useEffect(() => {
    if (priority && !failed && !leaseRef.current) thumbCache.setPriority(path, priority)
  }, [failed, path, priority])

  useEffect(() => () => {
    leaseRef.current?.release()
    leaseRef.current = null
  }, [])

  // Reused cells can still hold an older blob for this path. Adopt the
  // decoded node and its own URL in the same commit, before the lease effect.
  const error = prepared && 'error' in prepared ? prepared.error : failure
  const resource: ThumbnailResourceState = prepared && 'image' in prepared
    ? { status: 'ready', url: prepared.image.src, image: prepared.image }
    : error ? { status: 'error', error, retry } : state
  const url = resource.status === 'ready' ? resource.url : null
  const markFailed = useCallback(() => {
    const lease = leaseRef.current
    if (!lease || lease.url !== url) return
    thumbnailObjectUrlCache.discard(path, lease.url)
    lease.release()
    leaseRef.current = null
    setState(lease.borrowed ? { status: 'idle' } : { status: 'error', error: thumbnailDecodeError, retry })
  }, [path, retry, url])
  return { resource, markFailed }
}
