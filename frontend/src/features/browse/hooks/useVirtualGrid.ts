import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { defaultRangeExtractor, observeElementOffset, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { hasSlowThumbnails, shouldExtendThumbnailLead } from '../../../api/requestBudget'
import {
  getGridHeight, type GridOptions, type VirtualGridLayout,
} from '../model/virtualGridLayout'
import { gridOrigin, gridScrollTop, observeGridScroll, setGridExtent, setGridScrollTop } from '../model/gridScroll'
import { getGridWindow, type GridOrder, type GridGeometry, type GridMediaRange } from '../model/gridMediaWindow'
import { FAST_ROWS, PREFETCH_ROWS, settledLead, thumbnailLead, type Direction, type VisibleRowRange } from '../model/virtualGridPrefetch'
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
  const movement = useRef<{
    time: number
    lead?: VisibleRowRange['lead']
    direction?: VisibleRowRange['slowDirection']
  }>({ time: 0 })
  // The virtualizer keys its rows by the extractor. Change it only when
  // the extra rows switch sides or a prepared window takes over.
  const { lead, direction } = movement.current
  // The scroll observer can outlive its first (often empty) gallery.
  // Apply source policy here, against the order that will use the lead.
  const travel = lead?.window === 'extended' && !order.localOnly ? { ...lead, window: undefined } : lead
  const fast = !targetRange && travel?.window === 'extended' ? travel.direction : undefined
  const rangeExtractor = useMemo<typeof defaultRangeExtractor>(() =>
    range => galleryRange(targetRange ? { ...range, ...targetRange } : range, fast),
  [targetRange, fast])
  const rowVirtualizer = useVirtualizer({
    count: rowCount(layout),
    getScrollElement: () => containerRef.current,
    observeElementOffset: (instance, callback) => {
      notifyOffset.current = callback
      const unsubscribe = observeElementOffset(instance, (offset, scrolling) => {
        const element = instance.scrollElement
        if (!element) return
        // A delayed scroll-end event can still carry a pre-restore offset.
        const top = observeGridScroll(element, scrolling ? offset : element.scrollTop, scrolling)
        const time = performance.now()
        const delta = top - (instance.scrollOffset ?? top)
        const direction = scrolling && delta ? (delta > 0 ? 'forward' : 'backward') : movement.current.direction
        const lead = scrolling ? thumbnailLead(
          instance.scrollDirection, delta,
          time - movement.current.time, instance.scrollRect?.height ?? 0, movement.current.lead,
          shouldExtendThumbnailLead(movement.current.lead?.window === 'extended'),
        ) : undefined
        movement.current = { time, lead, direction }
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
    let next = rowVirtualizer.isScrolling ? travel : undefined
    if (!rowVirtualizer.isScrolling && order.localOnly && shouldExtendThumbnailLead()) {
      next = settledLead(direction, startIndex, endIndex, rowCount(layout))
    }
    visibleRange = { startIndex, endIndex, lead: next, slowDirection: hasSlowThumbnails() ? direction : undefined }
  }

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
    height, origin: gridOrigin(containerRef.current),
    visibleRange, targetTop: target?.top,
  }
}
