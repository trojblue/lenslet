import type { RequestPriority } from '../../../api/requestBudget'
import type { BrowseItemPayload } from '../../../lib/types'
import type { VirtualRowLike } from './virtualGridSession'

export type ThumbnailPriority = RequestPriority
export type VisibleRowRange = { startIndex: number; endIndex: number }

// Mounting extra rows keeps focus and scroll position stable. Only the two
// nearest rows on each side should compete for spare thumbnail slots.
export const PREFETCH_ROWS = 2

export function rowThumbnailPriority(
  index: number,
  visible: VisibleRowRange | null,
  allowPrefetch: boolean,
): ThumbnailPriority | undefined {
  if (!visible) return
  const distance = Math.max(visible.startIndex - index, index - visible.endIndex)
  if (distance <= 0) return 'visible'
  if (allowPrefetch && distance <= PREFETCH_ROWS) return 'prefetch'
}

type AdaptiveLayoutLike = {
  mode: 'adaptive'
  rows: Array<{ items: Array<{ item: Pick<BrowseItemPayload, 'path'> }> }>
}

type GridLayoutLike = {
  mode: 'grid'
  columns: number
}

type LayoutLike = AdaptiveLayoutLike | GridLayoutLike

function collectRowPaths(
  rowIndex: number,
  layout: LayoutLike,
  items: readonly Pick<BrowseItemPayload, 'path'>[],
): string[] {
  if (layout.mode === 'adaptive') {
    const rowData = layout.rows[rowIndex]
    return rowData ? rowData.items.map((rowItem) => rowItem.item.path) : []
  }

  const columns = Math.max(1, layout.columns)
  const start = rowIndex * columns
  return items.slice(start, start + columns).map((item) => item.path)
}

function rowIntersectsViewport(
  row: VirtualRowLike,
  viewportTop: number,
  viewportBottom: number,
): boolean {
  if (row.start == null) return true
  const rowEnd = row.end ?? (row.start + (row.size ?? 0))
  return rowEnd > viewportTop && row.start < viewportBottom
}

export function getDemandThumbPaths(
  virtualRows: readonly VirtualRowLike[],
  layout: LayoutLike,
  items: readonly Pick<BrowseItemPayload, 'path'>[],
  viewportTop: number,
  viewportHeight: number,
): string[] {
  if (virtualRows.length === 0) return []
  const viewportBottom = viewportTop + Math.max(0, viewportHeight)
  const paths: string[] = []

  for (const row of virtualRows) {
    if (!rowIntersectsViewport(row, viewportTop, viewportBottom)) continue
    paths.push(...collectRowPaths(row.index, layout, items))
  }

  return Array.from(new Set(paths))
}
