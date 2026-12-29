import { useLayoutEffect, useRef, type MutableRefObject, type RefObject } from 'react'
import { getGridWindow, type GridGeometry, type ReorderTop } from '../model/gridMediaWindow'
import { gridScrollTop } from '../model/gridScroll'
import { gridCell, gridNeighbors } from '../model/gridFocus'
import { getDemandThumbPaths } from '../model/virtualGridPrefetch'
import {
  getAnchorScrollTop,
  getGridRowForPath,
  getResumeWindowStart,
  getSelectionScrollTop,
  getTopAnchorPathForVisibleRows,
  type GridScrollAnchor,
  type VirtualRowLike,
} from '../model/virtualGridSession'
import { getRowScrollTop } from '../model/virtualGridScrollLifecycle'

type GalleryFrame = GridGeometry & {
  virtualRows: readonly VirtualRowLike[]
  onViewportChange?: (top: number, height: number) => void
}

type Viewport = GalleryFrame & {
  top: number
  height: number
  inset: number
  onPosition?: (anchor: GridScrollAnchor) => void
}
type Anchor = NonNullable<ReturnType<typeof getAnchor>>

function visiblePhotoRow(frame: Viewport, path: string) {
  const row = getGridRowForPath({ ...frame, path })
  const top = frame.top - frame.inset
  const footer = frame.options.captionH + frame.options.gap
  // A large scroll can precede the virtualizer's next batch of rows.
  if (!row || row.start >= top + frame.height || row.start + row.height - footer <= top) return null
  return row
}

// A live edit can reorder an unchanged query. Follow its keyboard target
// only if the photo was still visible before the new rows replaced it.
export function getReorderedFocusTop(
  before: Viewport,
  after: Pick<GalleryFrame, 'layout' | 'adaptiveRowMeta' | 'pathToIndex'>,
  path: string,
  height: number,
) {
  const previous = visiblePhotoRow(before, path)
  if (!previous) return null
  const index = before.pathToIndex.get(path)!
  const removed = !after.pathToIndex.has(path)
  // Reveal the replacement at the same position. A neighbor that also
  // moved elsewhere in a peer reorder must not drag the viewport with it.
  const target = removed ? gridNeighbors(before.items, index).find(candidate => {
    const next = after.pathToIndex.get(candidate)
    return next === index || next === index - 1
  }) : path
  if (!target) return null
  const row = getGridRowForPath({ ...after, path: target })
  if (!row) return null
  if (removed || index === after.pathToIndex.get(path)) {
    // Adding or removing a photo can expand the trailing row. Keep a fully
    // revealed caption in view without undoing a deliberate partial scroll.
    if (previous.start === row.start && previous.height === row.height) return null
    const revealed = getRowScrollTop(before.top, before.height - before.inset, previous.start, previous.height)
    if (Math.abs(revealed - before.top) >= 1) return null
    if (removed && previous.height <= before.height - before.inset && row.height > height) {
      // Share any overflow between the top controls and bottom caption.
      return row.start + (row.height - height) / 2
    }
  }
  return getRowScrollTop(before.top, height, row.start, row.height)
}

// A dock or thumbnail resize can completely regroup rows. Keep the first
// visible image (skip a trailing caption) and how far through it we were.
function getPosition(frame: Viewport): GridScrollAnchor | null {
  const { top, inset, options, items, layout, adaptiveRowMeta } = frame
  // The scrollbar can move thousands of rows ahead of the mounted cards.
  // Locate the first photo in the layout, skipping any trailing caption.
  const caption = options.captionH + options.gap
  const y = Math.max(0, top - inset + caption)
  const { rows } = getGridWindow(layout, adaptiveRowMeta, y, 1)
  const path = getTopAnchorPathForVisibleRows(items, layout, rows, y)
  if (!path) return null
  const from = visiblePhotoRow(frame, path)
  if (!from) return null
  const index = frame.pathToIndex.get(path)!
  return {
    path, index, windowStart: getResumeWindowStart(layout, index),
    offset: top - inset - from.start,
    imageHeight: Math.max(1, from.height - caption),
  }
}

function getAnchor(frame: Viewport, selected: ReadonlySet<string>, focused: string | null) {
  const position = getPosition(frame)
  if (!position) return null
  const { top, height, inset, width, options, items, layout, virtualRows } = frame
  const caption = options.captionH + options.gap
  // Read only the visible rows, even with the whole dataset selected. A user
  // who scrolled away from a selection should stay where they are.
  // In Select mode the keyboard target is independent of the ordered picks.
  // Space after a resize must still act on that photo.
  const visible = !focused && !selected.size ? [] : getDemandThumbPaths(
    virtualRows, layout, items, top - inset + caption, height - caption,
  ).filter(path => path === focused || selected.has(path))
  return {
    ...position, width, options, top, height, selected, focused,
    visible,
    firstPath: items[0]?.path,
  }
}

function getReflowTop(anchor: Anchor, frame: GridGeometry, height: number, inset: number) {
  const { path, options, visible, focused } = anchor
  if (frame.width === anchor.width && height === anchor.height && anchor.firstPath === frame.items[0]?.path
    && options.captionH === frame.options.captionH && options.viewMode === frame.options.viewMode
    && options.targetCell === frame.options.targetCell) return anchor.top

  const row = getGridRowForPath({ ...frame, path })
  if (!row) return null
  const top = getAnchorScrollTop(anchor, row, frame.options.captionH + frame.options.gap, inset)
  return getSelectionScrollTop(frame, { paths: visible, active: focused }, {
    scrollTop: top, clientHeight: height - inset,
  }) ?? top
}

function prepended(before: GridGeometry, after: GridGeometry): boolean {
  const added = after.items.length - before.items.length
  return added > 0 && before.items.length > 0
    && after.items[added].path === before.items[0].path
    && after.items[after.items.length - 1].path === before.items[before.items.length - 1].path
}

function remember(frame: Viewport) {
  if (!frame.onPosition) return
  const position = getPosition(frame)
  if (position) frame.onPosition(position)
}

export function useGridReflow(
  grid: RefObject<HTMLElement | null>,
  selected: ReadonlySet<string>,
  focused: string | null,
  syncScroll?: MutableRefObject<(() => void) | null>,
) {
  const previous = useRef<Viewport | null>(null)
  const origin = useRef<Anchor | null>(null)

  function sameTargets(anchor: Anchor) {
    // A modal temporarily suppresses grid focus. Keep the original position
    // until a different photo actually receives focus or the picks change.
    return anchor.selected === selected && (!focused || anchor.focused === focused)
  }

  function anchorFor(last: Viewport) {
    const anchor = origin.current
    return anchor && sameTargets(anchor) ? anchor : getAnchor(last, selected, focused)
  }

  // Resolve ordinary resizes before mounting any rows. On a new result the
  // browse query already prepared a window for its own destination.
  function resizeTarget(next: GridGeometry) {
    const last = previous.current
    if (!last || last.items !== next.items || (last.width === next.width && last.options === next.options)) return null
    const anchor = anchorFor(last)
    const top = anchor && getReflowTop(anchor, next, last.height, last.inset)
    return top === null ? null : { top, height: last.height }
  }

  // Use the same destination to stage a live reorder and to reveal it.
  // The gallery landmark parks focus while the old cells are inert.
  const reorderTop: ReorderTop = (element, next, height) => {
    const last = previous.current
    if (!last || last.pathToIndex === next.pathToIndex) return null
    if (prepended(last, next)) {
      const anchor = anchorFor(last)
      return anchor && getReflowTop(anchor, next, height, last.inset)
    }
    if (!focused) return null
    const active = document.activeElement
    if (!selected.has(focused) && active !== gridCell(focused)) return null
    if (active !== document.body && !element.contains(active) && active !== element.closest('[data-browse-shell]')) return null
    return getReorderedFocusTop(last, next, focused, height - last.inset)
  }
  useLayoutEffect(() => {
    const element = grid.current
    if (!element) return
    const capture = () => {
      const prior = previous.current
      if (!prior) return
      const top = gridScrollTop(element)
      if (prior.top !== top) {
        prior.top = top
        prior.onViewportChange?.(prior.top - prior.inset, prior.height)
        origin.current = null
      }
      remember(prior)
    }
    const scroll = () => {
      if (previous.current?.top !== gridScrollTop(element)) capture()
    }
    if (syncScroll) syncScroll.current = capture
    element.addEventListener('scroll', scroll, { passive: true })
    return () => {
      if (syncScroll) syncScroll.current = null
      element.removeEventListener('scroll', scroll)
    }
  }, [grid, syncScroll])

  function commit(
    frame: GalleryFrame,
    takeRequestedTop: (grid: HTMLElement, reflow: boolean) => number | null,
    restore: (grid: HTMLElement, top: number) => void,
    onPosition?: Viewport['onPosition'],
  ) {
    const element = grid.current
    if (!element) return
    const last = previous.current
    const inset = last && last.width === frame.width
      ? last.inset : parseFloat(getComputedStyle(element).paddingTop) || 0
    const height = element.clientHeight
    const earlier = last && prepended(last, frame)
    const sameStart = last && last.items[0]?.path === frame.items[0]?.path
    if (origin.current && !sameTargets(origin.current)) origin.current = null
    const resized = last && (last.width !== frame.width || last.height !== height || last.options !== frame.options)
    // A viewer can close in the same commit that prepends earlier pages.
    // The requested photo takes precedence over preserving the old viewport.
    const reflow = !!(earlier || (sameStart && resized))
    let top = takeRequestedTop(element, reflow)
    // Use the last committed scroll position. A shorter incoming layout
    // can clamp scrollTop before this effect runs, even without a scroll.
    if (top === null && !earlier) top = reorderTop(element, frame, height)
    if (top !== null) {
      origin.current = null
    } else if (last && reflow) {
      // Reuse this anchor until the user scrolls. Choosing a new first cell
      // from a regrouped row on every toggle slowly walks up the gallery.
      const anchor = anchorFor(last)
      top = anchor && getReflowTop(anchor, frame, height, inset)
      origin.current = anchor
    } else if (!sameStart || last.top !== gridScrollTop(element)) {
      origin.current = null
    }
    if (top !== null) restore(element, top)
    const current = { ...frame, inset, top: gridScrollTop(element), height, onPosition }
    previous.current = current
    if (last?.top !== current.top || last.height !== height || last.onViewportChange !== frame.onViewportChange) {
      current.onViewportChange?.(current.top - inset, height)
    }
    if (last?.top !== current.top || last.virtualRows !== frame.virtualRows
      || last.layout !== frame.layout || last.onPosition !== onPosition) remember(current)
  }
  return { resizeTarget, reorderTop, commit }
}
