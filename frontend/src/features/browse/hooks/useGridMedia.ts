import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../../api/client'
import { getBrowseRequestBudgetSnapshot } from '../../../api/requestBudget'
import {
  mediaErrorFromUnknown,
  thumbnailDecodeError,
  type MediaResourceError,
} from '../../../lib/mediaResourceState'
import { getGridMediaWindow, type GridOrder, type GridRestoreRequest, type GridMediaRange, type ReorderTop } from '../model/gridMediaWindow'
import { thumbnailObjectUrlCache, type ThumbnailObjectUrlLease } from '../model/thumbnailObjectUrlCache'
import { decodeThumbnailBeforeReveal } from '../model/thumbnailReveal'
import { canRequestCompact } from '../model/thumbnailSize'
import type { GridOptions } from '../model/virtualGridLayout'

type PreparedThumbnail = { image: HTMLImageElement } | { error: MediaResourceError }
type ReadyWindow = {
  ticket: object
  thumbnails: ReadonlyMap<string, PreparedThumbnail>
  range: GridMediaRange | null
}

export const PreparedThumbnails = createContext<ReadyWindow['thumbnails'] | null>(null)

export type GridMedia = {
  candidate: {
    ticket: object
    order: GridOrder
    offset: number
    waitForDetails: boolean
    publish: (window: ReadyWindow | null) => void
  } | null
  thumbnails: ReadyWindow['thumbnails'] | null
  range: GridMediaRange | null
}

// The query owns which result may be presented. The grid owns the dimensions,
// current scroll position and therefore which images that result needs.
export function useGridMedia(
  targetKey: string,
  resetKey: string,
  order: GridOrder,
  offset: number,
  prepare: boolean,
  waitForDetails: boolean,
): GridMedia {
  // A peer can change the order twice before the first decode completes.
  const ticket = useMemo(() => prepare ? {} : null, [targetKey, resetKey, order, offset, prepare])
  const [ready, setReady] = useState<ReadyWindow | null>(null)
  // Stage thumbnails alongside the Inspector and Metrics. Keep the leases
  // until the visible panels can adopt the same result.
  const held = waitForDetails && ready?.ticket === ticket
  useEffect(() => {
    // A newer decode can finish between this render and its passive cleanup.
    // Retire only the window we observed. Its successor is published once.
    if (ready && !held) setReady(current => current === ready ? null : current)
  }, [ready, held])
  const incoming = !held && ready?.ticket === ticket ? ready : null
  return {
    candidate: ticket && !incoming ? { ticket, order, offset, waitForDetails, publish: setReady } : null,
    thumbnails: incoming?.thumbnails ?? null,
    range: incoming?.range ?? null,
  }
}

// A local reorder often stays entirely inside the mounted rows. The cells
// still hold the leases and ThumbnailImage transfers decoded nodes between
// rows in the same commit. Never infer readiness from a cached URL alone.
function mountedThumbnails(grid: HTMLElement, paths: string[]) {
  const images = new Map<string, HTMLImageElement>()
  for (const image of grid.querySelectorAll<HTMLImageElement>('img[data-thumbnail-reveal="decoded"]')) {
    if (image.complete && image.naturalWidth && image.currentSrc === image.src) images.set(image.src, image)
  }
  const ready = new Map<string, { image: HTMLImageElement }>()
  for (const path of paths) {
    const url = thumbnailObjectUrlCache.peekUrl(path)
    const image = url && images.get(url)
    if (image) ready.set(path, { image })
  }
  return ready
}

function prepareWindow(
  grid: HTMLElement,
  candidate: NonNullable<GridMedia['candidate']>,
  { paths, range, geometry }: ReturnType<typeof getGridMediaWindow>,
) {
  const mounted = mountedThumbnails(grid, paths)
  if (mounted.size === paths.length) {
    // Opening Metrics can add columns without changing any photos. While
    // the counts load, leave these images with their cells. Recheck the
    // actual window when the panel is ready in case the user scrolled.
    if (candidate.waitForDetails) return null
    candidate.publish({ ticket: candidate.ticket, thumbnails: mounted, range })
    return { ticket: candidate.ticket, paths, dispose() {} }
  }
  const controller = new AbortController()
  const { signal } = controller
  const leases: ThumbnailObjectUrlLease[] = []
  const thumbnails = new Map<string, PreparedThumbnail>()

  async function prepare(path: string): Promise<PreparedThumbnail | null> {
    const error = thumbnailObjectUrlCache.peekFailure(path)
    if (error) return { error }
    let lease = thumbnailObjectUrlCache.acquireExisting(path)
    if (!lease) {
      try {
        const size = canRequestCompact(geometry, path) ? 'compact' : undefined
        const blob = await api.getThumb(path, signal, undefined, size)
        if (signal.aborted) return null
        lease = thumbnailObjectUrlCache.acquire(path, blob)
      } catch (cause) {
        if (signal.aborted) return null
        const error = mediaErrorFromUnknown(cause, 'Thumbnail failed to load.')
        thumbnailObjectUrlCache.recordFailure(path, error)
        return { error }
      }
    }
    leases.push(lease)
    // One new neighbor should not force a second decode of its entire
    // row. Hold the lease in case the old cell scrolls out while we wait.
    const ready = mounted.get(path)
    if (ready?.image.currentSrc === lease.url) return ready
    const image = new Image()
    image.decoding = 'async'
    image.src = lease.url
    try {
      await decodeThumbnailBeforeReveal(image)
      if (signal.aborted) return null
      return { image }
    } catch {
      if (signal.aborted) return null
      thumbnailObjectUrlCache.discard(path, lease.url)
      lease.release()
      if (lease.borrowed) return prepare(path)
      return { error: thumbnailDecodeError }
    }
  }

  // Stop feeding the shared request queue as soon as this result is superseded.
  let next = 0
  async function worker() {
    while (!signal.aborted && next < paths.length) {
      const path = paths[next++]
      const thumbnail = await prepare(path)
      if (thumbnail) thumbnails.set(path, thumbnail)
    }
  }
  const limit = getBrowseRequestBudgetSnapshot().limits.thumb
  void Promise.all(Array.from({ length: Math.min(limit, paths.length) }, worker)).then(() => {
    if (!signal.aborted) candidate.publish({ ticket: candidate.ticket, thumbnails, range })
  })

  return {
    ticket: candidate.ticket,
    paths,
    dispose() {
      controller.abort()
      // Mounted cards acquire their own lease in layout effects this commit.
      queueMicrotask(() => leases.forEach((lease) => lease.release()))
    },
  }
}

export function usePrepareGridMedia(
  candidate: GridMedia['candidate'],
  grid: React.RefObject<HTMLElement | null>,
  width: number,
  options: GridOptions,
  restore: GridRestoreRequest,
  reorderTop: ReorderTop,
) {
  const active = useRef<ReturnType<typeof prepareWindow>>(null)
  useLayoutEffect(() => {
    if (!candidate || !grid.current) {
      active.current?.dispose()
      active.current = null
      return
    }
    const window = getGridMediaWindow(grid.current, width, options, candidate, restore, reorderTop)
    const { paths } = window
    const previous = active.current
    if (previous?.ticket === candidate.ticket && previous.paths.length === paths.length
      && paths.every((path, i) => previous.paths[i] === path)) return
    // A resize can invalidate a prepared window while a panel is pending.
    if (previous?.ticket === candidate.ticket) candidate.publish(null)
    previous?.dispose()
    active.current = prepareWindow(grid.current, candidate, window)
  })
  useLayoutEffect(() => () => {
    active.current?.dispose()
    active.current = null
  }, [])
}
