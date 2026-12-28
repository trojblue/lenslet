import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { PreparedThumbnails } from './useGridMedia'
import { api } from '../../../api/client'
import { thumbCache } from '../../../lib/blobCache'
import { useLatestRef } from '../../../shared/hooks/useLatestRef'
import type { ThumbnailPriority } from '../model/virtualGridPrefetch'
import {
  isAbortMediaError,
  mediaErrorFromUnknown,
  type MediaResourceError,
} from '../../../lib/mediaResourceState'
import {
  thumbnailObjectUrlCache,
  type ThumbnailObjectUrlLease,
} from '../model/thumbnailObjectUrlCache'

type ThumbnailResourceState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; url: string; image?: HTMLImageElement }
  | { status: 'error'; error: MediaResourceError; retry: () => void }

export function useThumbnailResource(path: string, priority?: ThumbnailPriority): ThumbnailResourceState {
  // Focus can move to a mounted cell whose request is already queued.
  // Keep its subscription and abort signal intact as the viewport moves.
  const enabled = Boolean(priority)
  const priorityRef = useLatestRef(priority)
  useEffect(() => {
    if (priority === 'demand') thumbCache.prioritize(path)
  }, [path, priority])
  const preparedWindow = useContext(PreparedThumbnails)
  const prepared = preparedWindow?.get(path)
  const leaseRef = useRef<ThumbnailObjectUrlLease | null>(null)
  const [state, setState] = useState<ThumbnailResourceState>(() => {
    const existing = thumbnailObjectUrlCache.peekUrl(path)
    return existing
      ? { status: 'ready', url: existing }
      : { status: 'idle' }
  })
  const retry = useCallback(() => setState({ status: 'idle' }), [])
  const failure = state.status === 'ready' ? null : thumbnailObjectUrlCache.peekFailure(path)
  const staleError = !prepared && state.status === 'error' && !failure
  const adoptLease = useCallback((lease: ThumbnailObjectUrlLease) => {
    const previous = leaseRef.current
    leaseRef.current = lease
    setState(current => current.status === 'ready' && current.url === lease.url
      ? current : { status: 'ready', url: lease.url })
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

  const failed = state.status === 'error' || !!failure || !!(prepared && 'error' in prepared)
  useEffect(() => {
    if (leaseRef.current || !enabled || failed) return

    const existing = thumbnailObjectUrlCache.acquireExisting(path)
    if (existing) {
      adoptLease(existing)
      return
    }

    const request = new AbortController()
    setState({ status: 'loading' })
    api.getThumb(path, request.signal, priorityRef.current)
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
  }, [adoptLease, enabled, failed, path, priorityRef, retry])

  useEffect(() => () => {
    leaseRef.current?.release()
    leaseRef.current = null
  }, [])

  // Reused cells can still hold an older blob for this path. Adopt the
  // decoded node and its own URL in the same commit, before the lease effect.
  if (prepared) {
    if ('error' in prepared) return { status: 'error', error: prepared.error, retry }
    return { status: 'ready', url: prepared.image.src, image: prepared.image }
  }
  return failure ? { status: 'error', error: failure, retry } : state
}
