import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { defaultRangeExtractor, observeElementOffset, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { useLatestRef } from '../../../shared/hooks/useLatestRef'
import { hasSlowThumbnails, shouldExtendThumbnailLead } from '../../../api/requestBudget'
import {
  getGridHeight, type GridOptions, type VirtualGridLayout,
} from '../model/virtualGridLayout'
import { gridOrigin, gridScrollTop, observeGridScroll, setGridExtent, setGridScrollTop } from '../model/gridScroll'
import { getGridWindow, type GridOrder, type GridGeometry, type GridMediaRange } from '../model/gridMediaWindow'
import {
  FAST_ROWS, PREFETCH_ROWS, thumbnailMotion, type Direction, type ThumbnailMotion, type VisibleRowRange,
} from '../model/virtualGridPrefetch'
import { visiblePhotoBounds } from '../model/virtualGridSession'

// Page Up/Down leaves one row in view. Keep its destination mounted for
// the short scroll animation, without rebuilding eight extra rows on
// either side of a gallery showing just two or three large photos.
function galleryRange(range: Range, fast?: Direction) {
  const page = range.endIndex - range.startIndex
  const overscan = Math.max(PREFETCH_ROWS, Math.min(page, range.overscan))
  const extra = Math.max(0, FAST_ROWS - overscan)
  return defaultRangeExtractor({
    ...range, overscan,
    startIndex: range.startIndex - (fast === 'backward' ? extra : 0),
    endIndex: range.endIndex + (fast === 'forward' ? extra : 0),
  })
}

function rowCount(layout: VirtualGridLayout) {
  return layout.mode === 'adaptive' ? layout.rows.length : layout.rowCount
}

export function useVirtualGrid(
  containerRef: React.RefObject<HTMLElement | null>,
  order: GridOrder,
  options: GridOptions,
  resizeTarget: (geometry: GridGeometry) => { top: number; height: number } | null,
  preparedRange?: GridMediaRange | null,
) {
  const [{ width, inset }, setBox] = useState({ width: 0, inset: 0 })
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const style = getComputedStyle(el)
    const measure = (width: number) => setBox({ width, inset: parseFloat(style.paddingTop) || 0 })
    let measured = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    measure(measured)

    // A panel can disappear at a breakpoint. Lay out the newly available
    // space in this frame, using the browser's already measured content box.
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width)
      if (next === measured) return
      measured = next
      flushSync(() => measure(next))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [containerRef])

  const geometry = order.measure(width, options)
  const { layout, adaptiveRowMeta } = geometry
  const height = getGridHeight(layout, adaptiveRowMeta)
  // Repositioning the native scroll strip can keep the exact same virtual
  // rows. Their transforms must still update before the next paint.
  const [, redrawRows] = useReducer(value => value + 1, 0)
  useLayoutEffect(() => {
    const grid = containerRef.current
    if (grid) setGridExtent(grid, height, redrawRows)
  }, [containerRef, height])
  const target = preparedRange ? null : resizeTarget(geometry)
  const targetRange = target
    ? getGridWindow(layout, adaptiveRowMeta, target.top, target.height).range : preparedRange

  // A restored offset can be many rows beyond the old overscan. Mount its
  // decoded cards in this commit, then report the scroll position before
  // paint instead of waiting for the browser's next scroll event.
  const notifyOffset = useRef<((offset: number, scrolling: boolean) => void) | null>(null)
  const restoreOffset = useCallback((el: HTMLElement, top: number) => {
    setGridScrollTop(el, top)
    notifyOffset.current?.(gridScrollTop(el), false)
  }, [])
  // The observer can outlive its initial, often empty, gallery.
  const localOnly = useLatestRef(order.localOnly)
  const movement = useRef<ThumbnailMotion>({ time: 0, distance: 0 })
  // The virtualizer keys its rows by the extractor. Change it only when
  // the extra rows switch sides or a prepared window takes over.
  const { lead, direction } = movement.current
  const travel = lead?.extended && !order.localOnly ? { ...lead, extended: false } : lead
  const fast = !targetRange && travel?.extended ? travel.direction : undefined
  const rangeExtractor = useMemo<typeof defaultRangeExtractor>(() =>
    range => galleryRange(targetRange ? { ...range, ...targetRange } : range, fast),
  [targetRange, fast])
  const count = rowCount(layout)
  const rowVirtualizer = useVirtualizer({
    count,
    getScrollElement: () => containerRef.current,
    observeElementOffset: (instance, callback) => {
      notifyOffset.current = callback
      const unsubscribe = observeElementOffset(instance, (offset, scrolling) => {
        const element = instance.scrollElement
        if (!element) return
        // A delayed scroll-end event can still carry a pre-restore offset.
        const top = observeGridScroll(element, scrolling ? offset : element.scrollTop, scrolling)
        // Late handlers can arrive back to back during a slow scroll.
        // Sample the frame clock so a single delay cannot look like a fling.
        const frame = element.ownerDocument.timeline?.currentTime
        const time = typeof frame === 'number' ? frame : performance.now()
        const delta = scrolling ? top - (instance.scrollOffset ?? top) : 0
        const last = movement.current
        movement.current = thumbnailMotion(
          last, delta, time, instance.scrollRect?.height ?? 0,
          localOnly.current && shouldExtendThumbnailLead(last.lead?.extended),
        )
        callback(top, scrolling)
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
  const { from, to } = visiblePhotoBounds(
    virtualRows, (rowVirtualizer.scrollOffset ?? 0) - inset,
    rowVirtualizer.scrollRect?.height ?? 0, options.captionH + options.gap,
  )
  let visibleRange: VisibleRowRange | null = targetRange ?? null
  if (!visibleRange && from < to) {
    const startIndex = virtualRows[from].index
    const endIndex = virtualRows[to - 1].index
    const next = rowVirtualizer.isScrolling || (order.localOnly && travel?.priority === 'adjacent')
      ? travel : undefined
    visibleRange = {
      startIndex, endIndex, rowCount: count, lead: next,
      slowDirection: hasSlowThumbnails() ? direction : undefined,
    }
  }

  // A new count already invalidated the virtualizer's measurements. Only
  // remeasure if the same number of rows acquired different heights.
  const measured = useRef(layout)
  useLayoutEffect(() => {
    const last = measured.current
    measured.current = layout
    if (rowCount(last) !== count) return
    const changed = layout.mode === 'grid'
      ? last.mode !== 'grid' || layout.rowH !== last.rowH
      : last.mode !== 'adaptive' || layout.rows.some((row, i) => row.height !== last.rows[i]?.height)
    if (changed) rowVirtualizer.measure()
  }, [count, layout, rowVirtualizer])
  
  return {
    geometry, rowVirtualizer, virtualRows, restoreOffset,
    height, origin: gridOrigin(containerRef.current),
    visibleRange, targetTop: target?.top,
  }
}
