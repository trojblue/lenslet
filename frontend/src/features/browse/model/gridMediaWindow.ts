import type { BrowseItemPayload } from '../../../lib/types'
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
  resolveVirtualGridRestoreDecision,
  type AdaptiveRowMetric,
  type GridScrollAnchor,
  type ResolveRestoreDecisionParams,
} from './virtualGridSession'

export type GridRestoreRequest = Omit<ResolveRestoreDecisionParams, 'hasPath' | 'topAnchorPath'> & {
  orderChanged: boolean
  anchor: GridScrollAnchor | null
  caption: number
}

export type GridGeometry = {
  width: number
  options: GridOptions
  items: BrowseItemPayload[]
  pathToIndex: ReadonlyMap<string, number>
  layout: VirtualGridLayout
  adaptiveRowMeta: AdaptiveRowMetric[] | null
}

export type ReorderTop = (grid: HTMLElement, next: GridGeometry, height: number) => number | null

export type GridMediaRange = { startIndex: number; endIndex: number }

export function getGridRestoreTop(
  grid: HTMLElement,
  request: GridRestoreRequest,
  pathToIndex: ReadonlyMap<string, number>,
  layout: VirtualGridLayout,
  adaptiveRowMeta: AdaptiveRowMetric[] | null,
  viewportHeight = grid.clientHeight,
): number | null {
  const decision = request.orderChanged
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
    return row && getAnchorScrollTop(request.anchor, row, request.caption)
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
  { items, offset }: { items: BrowseItemPayload[]; offset: number },
  restore: GridRestoreRequest,
  reorderTop: ReorderTop,
): { paths: string[]; range: GridMediaRange | null } {
  const layout = buildVirtualGridLayout(width, items, options)
  const metrics = getAdaptiveRowMetrics(layout)
  const indices = new Map(items.map(({ path }, i) => [path, i]))
  // Loading the prefix can remove the range line, revealing another
  // partial row on the very first frame. Account for that in both the
  // destination and the list of thumbnails needed there.
  const rangeOnly = offset === 0
    ? grid.closest('[data-browse-shell]')?.querySelector<HTMLElement>('[data-range-only]') : null
  const viewportHeight = grid.clientHeight + (rangeOnly?.offsetHeight ?? 0)
  const requestedTop = getGridRestoreTop(grid, restore, indices, layout, metrics, viewportHeight)
    ?? reorderTop(grid, { width, options, items, layout, adaptiveRowMeta: metrics, pathToIndex: indices }, viewportHeight)
  const style = getComputedStyle(grid)
  const paddingTop = parseFloat(style.paddingTop) || 0
  const paddingBottom = parseFloat(style.paddingBottom) || 0
  const height = getGridHeight(layout, metrics)
  const maxTop = Math.max(0, height + paddingTop + paddingBottom - viewportHeight)
  const top = Math.min(maxTop, requestedTop ?? grid.scrollTop) - paddingTop
  const bottom = top + viewportHeight
  const rows = []
  if (layout.mode === 'grid') {
    const first = Math.max(0, Math.floor(top / layout.rowH))
    for (let i = first; i < layout.rowCount && i * layout.rowH < bottom; i++) {
      rows.push({ index: i, start: i * layout.rowH, size: layout.rowH })
    }
  } else {
    for (const [index, { start, height }] of (metrics ?? []).entries()) {
      if (start >= bottom) break
      if (start + height > top) rows.push({ index, start, size: height })
    }
  }
  // At a restored row boundary, the gutter (including the focus outline
  // inset) can intersect the previous row without revealing its content.
  const gutter = Math.max(options.gap, paddingTop)
  return {
    paths: getDemandThumbPaths(rows, layout, items, top + gutter, viewportHeight - gutter),
    range: rows.length ? { startIndex: rows[0].index, endIndex: rows[rows.length - 1].index } : null,
  }
}
