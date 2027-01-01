import type { BrowseItemPayload } from '../../../lib/types'
import { gridScrollTop } from './gridScroll'
import {
  buildVirtualGridLayout,
  getAdaptiveRowMetrics,
  getGridHeight,
  getRevealViewport,
  type GridOptions,
  type VirtualGridLayout,
} from './virtualGridLayout'
import { getDemandThumbPaths } from './virtualGridPrefetch'
import {
  getAnchorScrollTop,
  getGridRowForPath,
  getRestoreScrollTopForPath,
  getSelectionScrollTop,
  resolveVirtualGridRestoreDecision,
  type AdaptiveRowMetric,
  type GridScrollAnchor,
  type ResolveRestoreDecisionParams,
  type VisibleSelection,
} from './virtualGridSession'

export type GridRestoreRequest = Omit<ResolveRestoreDecisionParams, 'hasPath' | 'topAnchorPath'> & {
  orderChanged: boolean
  jumpTarget?: string | null
  visibleSelection?: VisibleSelection
  anchor: GridScrollAnchor | null
  caption: number
}

type GridImage = Pick<BrowseItemPayload, 'path' | 'width' | 'height' | 'size' | 'original_media'>

export type GridGeometry = {
  width: number
  options: GridOptions
  items: GridImage[]
  pathToIndex: ReadonlyMap<string, number>
  layout: VirtualGridLayout
  adaptiveRowMeta: AdaptiveRowMetric[] | null
}

// An immutable result order owns one path index and its latest layout.
// Preparing the visible photos and mounting them use identical measurements.
// New panel widths and view settings replace the old layout.
export function createGridOrder(source: GridImage[]) {
  const items = new Array<GridImage>(source.length)
  const paths = new Array<string>(source.length)
  const pathToIndex = new Map<string, number>()
  let localOnly = source.length > 0
  for (let i = 0; i < source.length; i++) {
    const { path, width, height, size, original_media } = source[i]
    items[i] = { path, width, height, size, original_media }
    localOnly &&= original_media?.source_kind === 'local'
    paths[i] = path
    pathToIndex.set(path, i)
  }
  let last: GridGeometry | undefined
  function measure(width: number, options: GridOptions): GridGeometry {
    if (last && last.width === width && last.options === options) return last
    const layout = buildVirtualGridLayout(width, items, options)
    last = { items, pathToIndex, width, options, layout, adaptiveRowMeta: getAdaptiveRowMetrics(layout) }
    return last
  }
  // Edits can replace a row without changing its position, geometry or
  // eligibility for prefetch. Keep live annotations out of this cache.
  function matches(rows: GridImage[]) {
    return items.length === rows.length && items.every((item, i) => {
      const row = rows[i]
      return item.path === row.path && item.width === row.width && item.height === row.height
        && item.size === row.size && item.original_media === row.original_media
    })
  }
  return { paths, pathToIndex, matches, measure, localOnly }
}

export type GridOrder = ReturnType<typeof createGridOrder>

export type ReorderTop = (grid: HTMLElement, next: GridGeometry, height: number) => number | null

export type GridMediaRange = { startIndex: number; endIndex: number }

// A resize can move the same photo thousands of rows. Find its new window
// from the incoming layout, before the virtualizer has seen the new offset.
export function getGridWindow(
  layout: VirtualGridLayout,
  metrics: AdaptiveRowMetric[] | null,
  top: number,
  viewportHeight: number,
) {
  const bottom = top + viewportHeight
  const rows = []
  if (layout.mode === 'grid') {
    const first = Math.max(0, Math.floor(top / layout.rowH))
    for (let i = first; i < layout.rowCount && i * layout.rowH < bottom; i++) {
      rows.push({ index: i, start: i * layout.rowH, size: layout.rowH })
    }
  } else if (metrics) {
    let first = 0
    let end = metrics.length
    while (first < end) {
      const mid = (first + end) >> 1
      if (metrics[mid].start + metrics[mid].height <= top) first = mid + 1
      else end = mid
    }
    for (let i = first; i < metrics.length && metrics[i].start < bottom; i++) {
      rows.push({ index: i, start: metrics[i].start, size: metrics[i].height })
    }
  }
  const range = rows.length ? { startIndex: rows[0].index, endIndex: rows[rows.length - 1].index } : null
  return { rows, range }
}

export function getGridRestoreTop(
  grid: HTMLElement,
  request: GridRestoreRequest,
  pathToIndex: ReadonlyMap<string, number>,
  layout: VirtualGridLayout,
  adaptiveRowMeta: AdaptiveRowMetric[] | null,
  viewportHeight = grid.clientHeight,
): number | null {
  if (request.jumpTarget) {
    const row = getGridRowForPath({ path: request.jumpTarget, pathToIndex, layout, adaptiveRowMeta })
    if (row) {
      // Show the requested photo with its neighbors on both sides.
      const height = getRevealViewport(grid, viewportHeight).clientHeight
      return Math.max(0, row.start - Math.max(0, height - row.height) / 2)
    }
  }
  if (request.visibleSelection) {
    return getSelectionScrollTop(
      { layout, pathToIndex, adaptiveRowMeta }, request.visibleSelection, getRevealViewport(grid, viewportHeight),
    ) ?? 0
  }
  const resumeRow = request.anchor && request.topAnchorToken !== request.appliedTopAnchorToken
  const decision = request.orderChanged && (request.selectedPath || !resumeRow)
    ? { path: request.selectedPath, source: 'selection' }
    : resolveVirtualGridRestoreDecision({
        ...request,
        topAnchorPath: request.anchor?.path ?? null,
        hasPath: (path) => pathToIndex.has(path),
      })
  // A new folder without a saved position starts at its first row. Use
  // this same top for preparing the photos and for the first visible paint.
  if (!decision) {
    return request.topAnchorToken && request.topAnchorToken !== request.appliedTopAnchorToken ? 0 : null
  }
  if (!decision.path || !pathToIndex.has(decision.path)) return 0
  const position = { path: decision.path, pathToIndex, layout, adaptiveRowMeta }
  if (decision.source === 'top-anchor' && request.anchor) {
    const row = getGridRowForPath(position)
    const inset = parseFloat(getComputedStyle(grid).paddingTop) || 0
    return row && getAnchorScrollTop(request.anchor, row, request.caption, inset)
  }
  return getRestoreScrollTopForPath({ ...position, revealWithin: getRevealViewport(grid, viewportHeight) })
}

// Predict the viewport that will replace today's grid. Use the same row
// measurements and scroll restoration as the visible virtualizer, without
// mounting a second tree or fetching its overscan.
export function getGridMediaWindow(
  grid: HTMLElement,
  width: number,
  options: GridOptions,
  { order, offset }: { order: GridOrder; offset: number },
  restore: GridRestoreRequest,
  reorderTop: ReorderTop,
): { paths: string[]; range: GridMediaRange | null; geometry: GridGeometry } {
  const geometry = order.measure(width, options)
  const { items, layout, adaptiveRowMeta: metrics, pathToIndex: indices } = geometry
  // A deep jump can add the range line. Loading the prefix can remove
  // it again. Both change which partial rows the first frame will reveal.
  const stack = grid.closest('[data-browse-shell]')?.querySelector<HTMLElement>('[data-grid-top-stack]')
  let viewportHeight = grid.clientHeight
  if (stack?.hidden && offset > 0) viewportHeight -= parseFloat(getComputedStyle(stack).height) || 0
  if (stack?.hasAttribute('data-range-only') && !offset) viewportHeight += stack.offsetHeight
  const requestedTop = getGridRestoreTop(grid, restore, indices, layout, metrics, viewportHeight)
    ?? reorderTop(grid, geometry, viewportHeight)
  const style = getComputedStyle(grid)
  const paddingTop = parseFloat(style.paddingTop) || 0
  const paddingBottom = parseFloat(style.paddingBottom) || 0
  const height = getGridHeight(layout, metrics)
  const maxTop = Math.max(0, height + paddingTop + paddingBottom - viewportHeight)
  const top = Math.min(maxTop, requestedTop ?? gridScrollTop(grid)) - paddingTop
  const { rows, range } = getGridWindow(layout, metrics, top, viewportHeight)
  // At a restored row boundary, the gutter (including the focus outline
  // inset) can intersect the previous row without revealing its content.
  const gutter = Math.max(options.gap, paddingTop)
  const paths = getDemandThumbPaths(rows, layout, items, top + gutter, viewportHeight - gutter)
  if (restore.jumpTarget) {
    const index = paths.indexOf(restore.jumpTarget)
    if (index > 0) paths.unshift(...paths.splice(index, 1))
  }
  return { paths, geometry, range }
}
