import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { defaultRangeExtractor, observeElementOffset, useVirtualizer, type Range } from '@tanstack/react-virtual'
import type { BrowseItemPayload } from '../../../lib/types'
import {
  buildVirtualGridLayout, getAdaptiveRowMetrics, type GridOptions, type VirtualGridLayout,
} from '../model/virtualGridLayout'
import { getGridWindow, type GridGeometry, type GridMediaRange } from '../model/gridMediaWindow'
import { PREFETCH_ROWS } from '../model/virtualGridPrefetch'

// Page Up/Down leaves one row in view. Keep its destination mounted for
// the short scroll animation, without rebuilding eight extra rows on
// either side of a gallery showing just two or three large photos.
function galleryRange(range: Range) {
  const page = range.endIndex - range.startIndex
  const overscan = Math.max(PREFETCH_ROWS, Math.min(page, range.overscan))
  return defaultRangeExtractor({ ...range, overscan })
}

function rowCount(layout: VirtualGridLayout) {
  return layout.mode === 'adaptive' ? layout.rows.length : layout.rowCount
}

export function useVirtualGrid(
  containerRef: React.RefObject<HTMLElement | null>,
  items: BrowseItemPayload[],
  options: GridOptions,
  resizeTarget: (geometry: GridGeometry) => { top: number; height: number } | null,
  preparedRange?: GridMediaRange | null,
) {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const style = getComputedStyle(el)
    let measured = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    setWidth(measured)

    // A panel can disappear at a breakpoint. Lay out the newly available
    // space in this frame, using the browser's already measured content box.
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width)
      if (next === measured) return
      measured = next
      flushSync(() => setWidth(next))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [containerRef])

  const layout = useMemo(
    () => buildVirtualGridLayout(width, items, options),
    [width, items, options],
  )
  const pathToIndex = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < items.length; i++) map.set(items[i].path, i)
    return map
  }, [items])
  const adaptiveRowMeta = useMemo(() => getAdaptiveRowMetrics(layout), [layout])
  const geometry = { width, items, options, layout, pathToIndex, adaptiveRowMeta }
  const target = preparedRange ? null : resizeTarget(geometry)
  const targetRange = target
    ? getGridWindow(layout, adaptiveRowMeta, target.top, target.height).range : preparedRange

  // A restored offset can be many rows beyond the old overscan. Mount its
  // decoded cards in this commit, then report the scroll position before
  // paint instead of waiting for the browser's next scroll event.
  const notifyOffset = useRef<((offset: number, scrolling: boolean) => void) | null>(null)
  const restoreOffset = useCallback((el: HTMLElement, top: number) => {
    el.scrollTop = top
    notifyOffset.current?.(el.scrollTop, false)
  }, [])
  // The virtualizer keys its rows by the extractor. Keep it stable across
  // layout updates while a prepared window is taking over, or reporting
  // the leading photo can cause the very same rows to be reported again.
  const rangeExtractor = useMemo<typeof defaultRangeExtractor>(() => targetRange
    ? range => galleryRange({ ...range, ...targetRange })
    : galleryRange, [targetRange])
  const rowVirtualizer = useVirtualizer({
    count: rowCount(layout),
    getScrollElement: () => containerRef.current,
    observeElementOffset: (instance, callback) => {
      notifyOffset.current = callback
      const unsubscribe = observeElementOffset(instance, (top, scrolling) => {
        // The virtualizer's delayed scroll-end callback can arrive between a
        // synchronous restore and its scroll event. Discard the old offset.
        const element = instance.scrollElement
        if (element) callback(scrolling ? top : element.scrollTop, scrolling)
      })
      return () => {
        notifyOffset.current = null
        unsubscribe?.()
      }
    },
    rangeExtractor,
    estimateSize: (i) => layout.mode === 'adaptive' ? layout.rows[i].height : layout.rowH,
    overscan: 8,
  })

  const virtualRows = rowVirtualizer.getVirtualItems()
  
  // A new count already invalidated the virtualizer's measurements. Only
  // remeasure if the same number of rows acquired different heights.
  const measured = useRef(layout)
  useLayoutEffect(() => {
    const last = measured.current
    measured.current = layout
    if (rowCount(last) !== rowCount(layout)) return
    const changed = layout.mode === 'grid'
      ? last.mode !== 'grid' || layout.rowH !== last.rowH
      : last.mode !== 'adaptive' || layout.rows.some((row, i) => row.height !== last.rows[i]?.height)
    if (changed) rowVirtualizer.measure()
  }, [layout, rowVirtualizer])
  
  return {
    geometry, rowVirtualizer, virtualRows, restoreOffset,
    visibleRange: targetRange ?? rowVirtualizer.range, targetTop: target?.top,
  }
}
