import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { defaultRangeExtractor, observeElementOffset, observeElementRect, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { useMediaQuery } from '../../../shared/hooks/useMediaQuery'
import { folderAncestors, type TreeRow } from './useFolderTreeRows'

const usePrepaint = typeof window === 'undefined' ? useEffect : useLayoutEffect
const WINDOW_THRESHOLD = 128

export function useFolderTreeWindow(
  rows: TreeRow[],
  current: string,
  focusedPath: string | null,
  active: boolean,
) {
  // The parent viewport's ref is assigned after this list's first layout effect.
  const tree = useRef<HTMLDivElement>(null)
  const getScrollElement = () => tree.current?.parentElement ?? null
  const index = useMemo(() => {
    const map = new Map<string, number>()
    rows.forEach((row, i) => { if (row.kind === 'folder') map.set(row.path, i) })
    return map
  }, [rows])
  function nearest(path: string) {
    const target = folderAncestors(path).reverse().find(parent => index.has(parent))
    return index.get(target ?? '') ?? 0
  }
  const selected = index.get(current)
  const branch = nearest(current)
  const entry = focusedPath ? nearest(focusedPath) : branch
  // On a deep link, keep a pending ancestor's Retry control reachable.
  const reveal = selected ?? (rows[branch + 1]?.kind === 'status' ? branch + 1 : undefined)
  const path = reveal === undefined ? undefined : rows[reveal].path
  const large = rows.length > WINDOW_THRESHOLD
  const coarse = useMediaQuery('(pointer: coarse)')
  const reportOffset = useRef<(scrolling: boolean) => void>()
  const rangeExtractor = useCallback((range: Range) => {
    const result = defaultRangeExtractor(range)
    // Keep keyboard focus and the current location in the accessibility tree.
    for (const i of [entry, branch, reveal]) {
      if (i !== undefined && !result.includes(i)) result.push(i)
    }
    return result.sort((a, b) => a - b)
  }, [entry, branch, reveal])
  const virtualizer = useVirtualizer({
    count: rows.length,
    enabled: large,
    getScrollElement,
    // Supply a nonempty range before the first measurement so focus and
    // the current path survive crossing the virtualization threshold.
    initialRect: { width: 0, height: typeof window === 'undefined' ? 1 : window.innerHeight },
    // Hidden tabs report zero height. Retain their last rendered range for
    // the first frame after the tools panel reopens.
    observeElementRect: (instance, update) => observeElementRect(instance, rect => {
      if (rect.height) update(rect)
    }),
    // A queued scroll event can read zero after the pane closes.
    observeElementOffset: (instance, update) => {
      const report = (scrolling: boolean) => {
        const viewport = instance.scrollElement
        if (viewport?.clientHeight) update(viewport.scrollTop, scrolling)
      }
      reportOffset.current = report
      return observeElementOffset(instance, (_, scrolling) => report(scrolling))
    },
    initialOffset: () => getScrollElement()?.scrollTop ?? 0,
    estimateSize: () => coarse ? 44 : 32,
    paddingStart: 4,
    paddingEnd: 4,
    overscan: 8,
    rangeExtractor,
  })
  usePrepaint(() => { virtualizer.measure() }, [virtualizer, coarse])

  // Some browsers drop scrollTop when an ancestor is hidden. Capture the
  // outgoing position before that change, even if scroll hasn't fired yet.
  const hiddenOffset = useRef(0)
  usePrepaint(() => {
    const viewport = tree.current?.parentElement
    if (!active || !viewport) return
    viewport.scrollTop = hiddenOffset.current
    return () => { hiddenOffset.current = viewport.scrollTop }
  }, [active])

  const revealed = useRef<string | null>(null)
  usePrepaint(() => {
    if (!active || !path) return
    const row = tree.current?.querySelector<HTMLElement>(`[data-index="${reveal}"]`)
    if (!row) return
    if (path !== revealed.current) row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    revealed.current = path
    return keepVisibleOnResize(row)
  }, [reveal, path, active, large])

  usePrepaint(() => {
    if (active && large) reportOffset.current?.(false)
  }, [active, large, path])

  return { tree, entry, selected, virtualizer: large ? virtualizer : null }
}

// Loading smart folders or opening their form reduces the tree's height.
// Only keep the current row in view if it was visible before the resize.
function keepVisibleOnResize(row: HTMLElement) {
  const viewport = row.closest<HTMLElement>('.folder-tree-scroll')
  if (!viewport) return
  let height = viewport.clientHeight
  let original = viewport.scrollTop
  let adjusted = original
  const observer = new ResizeObserver(() => {
    const previous = height
    height = viewport.clientHeight
    if (!height || height === previous) return
    // A taller viewport may have already clamped scrollTop to its new limit.
    const clamped = Math.min(adjusted, viewport.scrollHeight - height)
    const scrolled = Math.abs(viewport.scrollTop - clamped) > 1
    const offset = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    const before = scrolled ? offset : offset + viewport.scrollTop - adjusted
    if (before < -1 || before + row.offsetHeight > previous + 1) return
    // Undo our correction when space returns, unless the user has scrolled.
    if (scrolled) original = viewport.scrollTop
    else if (height > previous) viewport.scrollTop = original
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    adjusted = viewport.scrollTop
  })
  observer.observe(viewport)
  return () => observer.disconnect()
}
