import { gridScrollTop } from './gridScroll'
import { flatLayout } from './layouts'
import { computeAdaptiveRows } from './adaptive'
import type { BrowseItemPayload, ViewMode } from '../../../lib/types'

type Dimensions = Pick<BrowseItemPayload, 'width' | 'height'>

export type GridOptions = {
  gap: number
  targetCell: number
  aspect: { w: number; h: number }
  captionH: number
  viewMode: ViewMode
}

type AdaptiveVirtualGridLayout = { mode: 'adaptive'; rows: ReturnType<typeof computeAdaptiveRows> }
type FlatVirtualGridLayout = {
  mode: 'grid'
  columns: number
  cellW: number
  mediaH: number
  rowH: number
  rowCount: number
}

export type VirtualGridLayout = AdaptiveVirtualGridLayout | FlatVirtualGridLayout

function buildAdaptiveLayout(width: number, items: Dimensions[], opts: GridOptions): AdaptiveVirtualGridLayout {
  const rows = computeAdaptiveRows({
    items,
    containerWidth: width,
    targetHeight: opts.targetCell,
    gap: opts.gap,
    captionH: opts.captionH,
  })
  return { mode: 'adaptive', rows }
}

function buildGridLayout(width: number, items: Dimensions[], opts: GridOptions): FlatVirtualGridLayout {
  const { columns, cellW, mediaH, rowH } = flatLayout({
    containerW: width,
    gap: opts.gap,
    targetCell: opts.targetCell,
    aspect: opts.aspect,
    captionH: opts.captionH,
  })
  const rowCount = Math.ceil(items.length / Math.max(1, columns))
  return { mode: 'grid', columns, cellW, mediaH, rowH, rowCount }
}

export function buildVirtualGridLayout(
  width: number,
  items: Dimensions[],
  options: GridOptions,
): VirtualGridLayout {
  return options.viewMode === 'adaptive'
    ? buildAdaptiveLayout(width, items, options)
    : buildGridLayout(width, items, options)
}

export function getAdaptiveRowMetrics(layout: VirtualGridLayout) {
  if (layout.mode !== 'adaptive') return null
  let offset = 0
  return layout.rows.map(({ height }) => {
    const start = offset
    offset += height
    return { start, height }
  })
}

// The virtualizer refreshes its estimates in a layout effect. The first
// scroll after a reorder already needs the incoming rows' full height.
export function getGridHeight(layout: VirtualGridLayout, metrics: ReturnType<typeof getAdaptiveRowMetrics>) {
  if (layout.mode === 'grid') return layout.rowH * layout.rowCount
  const last = metrics?.[metrics.length - 1]
  return last ? last.start + last.height : 0
}

export function getRevealViewport(grid: HTMLElement, viewportHeight = grid.clientHeight) {
  // Row offsets start below the padding and already include a trailing gap.
  const inset = Number.parseFloat(getComputedStyle(grid).paddingTop) || 0
  return { scrollTop: gridScrollTop(grid), clientHeight: viewportHeight - inset }
}
