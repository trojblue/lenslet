import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { defaultRangeExtractor, observeElementOffset, useVirtualizer } from '@tanstack/react-virtual'
import type { BrowseItemPayload } from '../../../lib/types'
import { buildVirtualGridLayout, type GridOptions } from '../model/virtualGridLayout'
import type { GridMediaRange } from '../model/gridMediaWindow'

export function useVirtualGrid(
  containerRef: React.RefObject<HTMLElement | null>,
  items: BrowseItemPayload[],
  opts: GridOptions,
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
    () => buildVirtualGridLayout(width, items, opts),
    [width, items, opts],
  )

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
  const rangeExtractor = useMemo<typeof defaultRangeExtractor>(() => preparedRange
    ? range => defaultRangeExtractor({ ...range, ...preparedRange })
    : defaultRangeExtractor, [preparedRange])
  const rowVirtualizer = useVirtualizer({
    count: layout.mode === 'adaptive' ? layout.rows.length : layout.rowCount,
    getScrollElement: () => containerRef.current,
    observeElementOffset: (instance, callback) => {
      notifyOffset.current = callback
      const unsubscribe = observeElementOffset(instance, callback)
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
  
  // Revisions to a photo's rating, notes or scores do not change the
  // virtualizer's offsets. Measuring again also schedules an extra render.
  const measured = useRef(layout)
  useLayoutEffect(() => {
    const last = measured.current
    measured.current = layout
    const changed = layout.mode === 'grid'
      ? last.mode !== 'grid' || layout.rowH !== last.rowH
      : last.mode !== 'adaptive' || layout.rows.some((row, i) => row.height !== last.rows[i]?.height)
    if (changed) rowVirtualizer.measure()
  }, [layout, rowVirtualizer])
  
  return { width, layout, rowVirtualizer, virtualRows, restoreOffset }
}
