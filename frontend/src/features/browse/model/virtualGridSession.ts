import { BACKEND_BROWSE_PAGE_SIZE } from '../../../lib/constants'
import type { BrowseItemPayload } from '../../../lib/types'
import { getRowScrollTop } from './virtualGridScrollLifecycle'

type GridLayoutLike = {
  mode: 'grid'
  columns: number
  rowH: number
}

type AdaptiveLayoutRowLike = {
  items: Array<{ originalIndex: number }>
}

export type AdaptiveLayoutLike = {
  mode: 'adaptive'
  rows: AdaptiveLayoutRowLike[]
}

export type VirtualGridLayoutLike = GridLayoutLike | AdaptiveLayoutLike
export type VirtualRowLike = {
  index: number
  start?: number
  end?: number
  size?: number
}

export type AdaptiveRowMetric = {
  start: number
  height: number
}

export type GridScrollAnchor = {
  path: string
  index: number
  windowStart: number
  offset: number
  imageHeight: number
}

// Start a distant page on a real row boundary. Starting at an arbitrary
// half-page before the photo can shift it horizontally by several columns.
export function getResumeWindowStart(layout: VirtualGridLayoutLike, index: number): number {
  const start = index - Math.floor(BACKEND_BROWSE_PAGE_SIZE / 2)
  if (start <= 0) return 0
  if (layout.mode === 'grid') return start - start % layout.columns
  return layout.rows[findAdaptiveRowIndex(layout.rows, start)]?.items[0]?.originalIndex ?? 0
}

// Preserve the visible fraction of a photograph when its row changes size.
// A negative offset is the small gap before the first visible image.
export function getAnchorScrollTop(anchor: GridScrollAnchor, row: AdaptiveRowMetric, caption: number, inset: number): number {
  const { offset, imageHeight } = anchor
  const within = offset <= 0 ? offset : offset * (row.height - caption) / imageHeight
  // Fractional justified rows otherwise lose a pixel on each restoration
  // in engines that truncate the value assigned to scrollTop.
  return Math.round(row.start + inset + within)
}

export type VisibleGridCellLike = {
  path: string
  top: number
  left: number
  bottom: number
}

export type VirtualGridRestoreDecision = {
  source: 'selection' | 'top-anchor'
  path: string
  token: number
}

export function findAdaptiveRowIndex(
  rows: AdaptiveLayoutRowLike[],
  itemIndex: number,
): number {
  let low = 0
  let high = rows.length - 1

  while (low <= high) {
    const mid = (low + high) >> 1
    const row = rows[mid]
    const firstIndex = row.items[0]?.originalIndex ?? -1
    const lastIndex = row.items[row.items.length - 1]?.originalIndex ?? -1

    if (itemIndex >= firstIndex && itemIndex <= lastIndex) {
      return mid
    }
    if (itemIndex < firstIndex) {
      high = mid - 1
    } else {
      low = mid + 1
    }
  }

  return 0
}

export function collectVisiblePaths(
  items: BrowseItemPayload[],
  layout: VirtualGridLayoutLike,
  virtualRows: readonly VirtualRowLike[],
): Set<string> {
  const next = new Set<string>()
  for (const row of virtualRows) {
    if (layout.mode === 'adaptive') {
      const rowData = layout.rows[row.index]
      if (!rowData) continue
      for (const rowItem of rowData.items) {
        next.add(items[rowItem.originalIndex].path)
      }
      continue
    }
    const start = row.index * layout.columns
    const end = Math.min(items.length, start + layout.columns)
    for (let index = start; index < end; index += 1) {
      const item = items[index]
      if (item) next.add(item.path)
    }
  }
  return next
}

// Use the same device-pixel boundary for the translated row and its
// visibility. A fractional offset can round an entire row below the fold.
export function paintedRowStart(start: number) {
  const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1
  return Math.round(start * ratio) / ratio
}

// Mounted rows include overscan. Only count photos intersecting the scrollport,
// skipping the caption and gap at the bottom of each virtual row.
export function visiblePhotoBounds(
  rows: readonly { start: number; end: number }[],
  top: number,
  height: number,
  footer: number,
) {
  let from = 0
  let to = height > 0 ? rows.length : 0
  while (from < to) {
    const row = rows[from]
    if (paintedRowStart(row.start) + (row.end - row.start) > top + footer) break
    from++
  }
  while (to > from && paintedRowStart(rows[to - 1].start) >= top + height) to--
  return { from, to }
}

export function trackViewportPhotos(
  items: BrowseItemPayload[],
  layout: VirtualGridLayoutLike,
  rows: readonly { index: number; start: number; end: number }[],
  footer: number,
  report: (paths: Set<string>) => void,
) {
  let first = -1
  let end = -1
  return (top: number, height: number) => {
    const { from, to } = visiblePhotoBounds(rows, top, height, footer)
    // Scroll events inside the same rows need no new sets or React updates.
    if (from === first && to === end) return
    first = from
    end = to
    report(collectVisiblePaths(items, layout, rows.slice(first, end)))
  }
}

export function getTopAnchorPathForVisibleRows(
  items: readonly Pick<BrowseItemPayload, 'path'>[],
  layout: VirtualGridLayoutLike,
  virtualRows: readonly VirtualRowLike[],
  scrollTop: number,
): string | null {
  const topRow = resolveTopVisibleRow(virtualRows, scrollTop)
  if (!topRow) return null

  const itemIndex = layout.mode === 'adaptive'
    ? layout.rows[topRow.index]?.items[0]?.originalIndex
    : topRow.index * layout.columns
  return itemIndex === undefined ? null : items[itemIndex]?.path ?? null
}

export function getTopAnchorPathForVisibleCells(
  cells: readonly VisibleGridCellLike[],
  viewportTop: number,
  viewportBottom: number,
): string | null {
  let topPath: string | null = null
  let top = Number.POSITIVE_INFINITY
  let left = Number.POSITIVE_INFINITY

  for (const cell of cells) {
    if (!cell.path) continue
    if (cell.bottom <= viewportTop || cell.top >= viewportBottom) continue
    if (cell.top > top) continue
    if (cell.top === top && cell.left >= left) continue
    topPath = cell.path
    top = cell.top
    left = cell.left
  }

  return topPath
}

function resolveTopVisibleRow(
  virtualRows: readonly VirtualRowLike[],
  scrollTop: number,
): VirtualRowLike | null {
  if (virtualRows.length === 0) return null

  const targetTop = Math.max(0, scrollTop)
  for (const row of virtualRows) {
    const rowStart = row.start ?? 0
    const rowEnd = row.end ?? (rowStart + (row.size ?? 0))
    // Fractional row offsets can round down when assigned to scrollTop. A
    // subpixel remainder must not move the anchor back a row on each reflow.
    if (rowEnd - targetTop >= 1) {
      return row
    }
  }

  return virtualRows[0]
}

export type ResolveRestoreDecisionParams = {
  selectionToken: number | undefined
  appliedSelectionToken: number
  selectedPath: string | null
  topAnchorToken: number | undefined
  appliedTopAnchorToken: number
  topAnchorPath: string | null
  hasPath: (path: string) => boolean
}

export function resolveVirtualGridRestoreDecision({
  selectionToken,
  appliedSelectionToken,
  selectedPath,
  topAnchorToken,
  appliedTopAnchorToken,
  topAnchorPath,
  hasPath,
}: ResolveRestoreDecisionParams): VirtualGridRestoreDecision | null {
  const normalizedSelectionToken = selectionToken ?? 0
  if (
    normalizedSelectionToken > 0
    && normalizedSelectionToken !== appliedSelectionToken
    && selectedPath
    && hasPath(selectedPath)
  ) {
    return {
      source: 'selection',
      path: selectedPath,
      token: normalizedSelectionToken,
    }
  }

  const normalizedTopAnchorToken = topAnchorToken ?? 0
  if (
    normalizedTopAnchorToken > 0
    && normalizedTopAnchorToken !== appliedTopAnchorToken
    && topAnchorPath
    && hasPath(topAnchorPath)
  ) {
    return {
      source: 'top-anchor',
      path: topAnchorPath,
      token: normalizedTopAnchorToken,
    }
  }

  return null
}

type GetRestoreScrollTopForPathParams = {
  path: string
  pathToIndex: ReadonlyMap<string, number>
  layout: VirtualGridLayoutLike
  adaptiveRowMeta: ReadonlyArray<AdaptiveRowMetric> | null
  revealWithin?: { scrollTop: number; clientHeight: number }
}

export function getGridRowForPath({
  path,
  pathToIndex,
  layout,
  adaptiveRowMeta,
}: GetRestoreScrollTopForPathParams): AdaptiveRowMetric | null {
  const index = pathToIndex.get(path)
  if (index == null || index < 0) return null

  return layout.mode === 'grid'
    ? { start: Math.floor(index / Math.max(1, layout.columns)) * layout.rowH, height: layout.rowH }
    : adaptiveRowMeta?.[findAdaptiveRowIndex(layout.rows, index)] ?? null
}

export function getRestoreScrollTopForPath(options: GetRestoreScrollTopForPathParams): number | null {
  const { revealWithin } = options
  const row = getGridRowForPath(options)
  if (!row) return null
  if (!revealWithin) return row.start
  return getRowScrollTop(revealWithin.scrollTop, revealWithin.clientHeight, row.start, row.height)
}

export type VisibleSelection = { paths: readonly string[]; active: string | null }

// Reflow and sort both move picks between rows. Only consider photos that
// were in view and still belong to the loaded window, in their new order.
export function getSelectionScrollTop(
  grid: Omit<GetRestoreScrollTopForPathParams, 'path' | 'revealWithin'>,
  selection: VisibleSelection,
  { scrollTop, clientHeight }: { scrollTop: number; clientHeight: number },
): number | null {
  let start = Infinity
  let end = 0
  let target: AdaptiveRowMetric | null = null
  for (const path of selection.paths) {
    const row = getGridRowForPath({ ...grid, path })
    if (!row) continue
    start = Math.min(start, row.start)
    end = Math.max(end, row.start + row.height)
    if (!target || path === selection.active) target = row
  }
  if (!target) return null
  if (end - start <= clientHeight) return getRowScrollTop(scrollTop, clientHeight, start, end - start)
  // When the pair no longer fits, use the spare height for the other
  // photo while keeping the active one fully in view.
  const top = Math.min(Math.max(scrollTop, start), end - clientHeight)
  return getRowScrollTop(top, clientHeight, target.start, target.height)
}
