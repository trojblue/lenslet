import { useLayoutEffect, useRef } from 'react'
import { api } from '../../../api/client'
import { getBrowseRequestBudgetSnapshot } from '../../../api/requestBudget'
import type { GridGeometry } from '../model/gridMediaWindow'
import { canPrefetchMedia } from '../model/prefetchPolicy'
import { canRequestCompact } from '../model/thumbnailSize'
import { nearbyThumbnailPaths, PREFETCH_ROWS, type VisibleRowRange } from '../model/virtualGridPrefetch'

const PAUSE_MS = 500

function prepareWhileIdle(paths: string[], geometry: GridGeometry) {
  const listeners = new AbortController()
  const { signal } = listeners
  let timer: number | undefined

  function pause() {
    window.clearTimeout(timer)
    timer = document.hidden ? undefined : window.setTimeout(() => {
      timer = undefined
      void advance()
    }, PAUSE_MS)
  }

  async function advance() {
    if (signal.aborted || document.hidden || timer !== undefined) return
    if (!paths.length || !canPrefetchMedia()) return listeners.abort()
    const { inflight, queued } = getBrowseRequestBudgetSnapshot()
    if (Object.values(inflight).some(Boolean) || Object.values(queued).some(Boolean)) return pause()

    // Once submitted, let the current read finish. A newly visible cell
    // can join it without making the server decode the same photo twice.
    const path = paths.shift()!
    await api.prefetchThumb(path, undefined, canRequestCompact(geometry, path))
    void advance()
  }

  document.addEventListener('visibilitychange', pause, { signal })
  for (const event of ['wheel', 'pointerdown', 'keydown']) {
    document.addEventListener(event, pause, { capture: true, passive: true, signal })
  }
  pause()
  return () => {
    listeners.abort()
    window.clearTimeout(timer)
  }
}

export function useNearbyThumbnails(
  enabled: boolean, geometry: GridGeometry, visible: VisibleRowRange | null, scrolling: boolean,
) {
  const last = useRef({ start: 0, backward: false })
  const startIndex = visible?.startIndex
  const endIndex = visible?.endIndex
  useLayoutEffect(() => {
    if (!enabled || startIndex == null || endIndex == null) return
    const { start, backward } = last.current
    const earlier = startIndex > PREFETCH_ROWS && (startIndex === start ? backward : startIndex < start)
    last.current = { start: startIndex, backward: earlier }
    if (scrolling || !canPrefetchMedia()) return
    const paths = nearbyThumbnailPaths(geometry.layout, geometry.items, { startIndex, endIndex }, earlier)
    if (paths.length) return prepareWhileIdle(paths, geometry)
  }, [enabled, geometry, startIndex, endIndex, scrolling])
}
