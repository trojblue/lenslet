import type { RequestPriority } from '../../../lib/browseHotpath'
import type { BrowseItemPayload } from '../../../lib/types'
import type { AdaptiveLayoutLike, VirtualRowLike } from './virtualGridSession'

export type ThumbnailPriority = RequestPriority
export type Direction = 'forward' | 'backward'
type Lead = { direction: Direction; priority: 'incoming' | 'adjacent' | 'prefetch'; extended?: boolean }
export type VisibleRowRange = {
  startIndex: number
  endIndex: number
  rowCount?: number
  lead?: Lead
  slowDirection?: Direction
}

// Two rows on either side, with one extra in the direction of travel.
// During expensive decodes a fling can cover a screen in one read.
export const PREFETCH_ROWS = 2
export const FAST_ROWS = 6
const FAST_VIEWPORT_MS = 110
const LOOKAHEAD_MS = 650

export type ThumbnailMotion = {
  time: number
  distance: number
  direction?: Direction
  pageStep?: boolean
  lead?: Lead
}

// Two steps in one direction can borrow the next row. Keep the longer
// lead for a fast pass over at least two screens of slow local images.
export function thumbnailMotion(
  previous: ThumbnailMotion, delta: number, time: number, height: number, busy = false,
): ThumbnailMotion {
  const step = Math.abs(delta)
  if (!step) {
    const { direction, lead } = previous
    const rest: ThumbnailMotion = { time, distance: 0, direction }
    if (busy && lead?.extended) rest.lead = { direction: lead.direction, priority: 'adjacent' }
    return rest
  }

  const direction = delta > 0 ? 'forward' : 'backward'
  const pageStep = step >= height
  // A wheel can advance a little over one screen with each tick. Start
  // a new measurement when switching between these steps and smooth motion.
  if (pageStep && (!busy || step >= 2 * height)) return { time, distance: 0, direction }
  const prior = previous.direction === direction && previous.pageStep === pageStep ? previous.distance : 0
  const distance = prior + step
  const next: ThumbnailMotion = { time, distance, direction, pageStep }
  if (!prior) {
    // Hold the same window through the first small step after a pause.
    const lead = previous.lead
    if (busy && !pageStep && lead?.priority === 'adjacent' && lead.direction === direction) next.lead = lead
    return next
  }

  const elapsed = time - previous.time
  if (step * LOOKAHEAD_MS > height * elapsed) {
    const fast = elapsed > 0 && step * FAST_VIEWPORT_MS > height * elapsed
    // A short movement can expose an unfinished row. Let it finish
    // before the next rows compete for slow, local decodes.
    if (busy && !fast && distance < height / 2) {
      next.lead = { direction, priority: 'adjacent' }
      return next
    }
    const extended = busy && distance >= 2 * height && (fast || previous.lead?.extended === true)
    next.lead = { direction, priority: 'incoming', extended }
  } else if (previous.lead) {
    // Keep the extra row subscribed when a swipe slows down.
    next.lead = { direction, priority: 'prefetch' }
  }
  return next
}

export function rowThumbnailPriority(
  index: number,
  visible: VisibleRowRange | null,
  allowPrefetch: boolean,
): ThumbnailPriority | undefined {
  if (!visible) return
  const distance = Math.max(visible.startIndex - index, index - visible.endIndex)
  // During a fast pass over slow originals, keep the moving window
  // subscribed but spend no bandwidth beyond it. Resume one row ahead.
  if (allowPrefetch && visible.slowDirection && visible.lead?.priority === 'incoming') {
    return distance <= 0 ? 'incoming' : undefined
  }
  if (distance <= 0) return 'visible'
  if (!allowPrefetch) return
  const side = index > visible.endIndex ? 'forward' : 'backward'
  if (visible.slowDirection) return side === visible.slowDirection && distance === 1 ? 'prefetch' : undefined
  const { lead } = visible
  const ahead = lead?.direction === side
  // After a fling, prepare three rows ahead and one behind. Finishing the
  // closest row first keeps a short follow-up scroll responsive.
  if (lead?.priority === 'adjacent') {
    if (distance > (ahead ? PREFETCH_ROWS + 1 : PREFETCH_ROWS - 1)) return
    return ahead && distance === 1 ? 'adjacent' : 'prefetch'
  }
  if (ahead) {
    const remaining = side === 'forward'
      ? (visible.rowCount ?? Infinity) - visible.endIndex - 1 : visible.startIndex
    const rows = lead.extended ? Math.min(FAST_ROWS, remaining) : PREFETCH_ROWS + 1
    // Keep the outer pair in the incoming slots until they enter view.
    // Near either end of the gallery, the window itself gets shorter.
    if (lead.extended && distance <= rows - PREFETCH_ROWS) {
      return distance === 1 ? 'adjacent' : 'prefetch'
    }
    if (distance <= rows) return lead.priority
  }
  // Rows mount in document order. Without a separate priority the
  // newest, outermost row can start before either adjacent row.
  if (distance === 1) return 'adjacent'
  if (distance <= PREFETCH_ROWS) return 'prefetch'
}

type GridLayoutLike = {
  mode: 'grid'
  columns: number
}

type LayoutLike = AdaptiveLayoutLike | GridLayoutLike

// Keep the idle window fixed, even when some candidates are already cached.
// Never scan a whole list looking for an eligible or uncached photo.
const IDLE_COUNT = 12
const IDLE_BYTES = 256 * 1024 * 1024

export function nearbyThumbnailPaths(
  layout: LayoutLike,
  items: readonly Pick<BrowseItemPayload, 'path' | 'size' | 'original_media'>[],
  visible: VisibleRowRange,
  backward: boolean,
): string[] {
  const row = backward ? visible.startIndex - PREFETCH_ROWS - 1 : visible.endIndex + PREFETCH_ROWS + 1
  const group = layout.mode === 'adaptive' ? layout.rows[row]?.items : undefined
  const start = layout.mode === 'grid'
    ? (backward ? (row + 1) * layout.columns - 1 : row * layout.columns)
    : group?.[backward ? group.length - 1 : 0]?.originalIndex
  if (start == null) return []

  let remaining = IDLE_BYTES
  const paths: string[] = []
  for (let i = 0; i < IDLE_COUNT; i++) {
    const item = items[start + (backward ? -i : i)]
    if (!item) break
    const policy = item.original_media
    if (policy?.source_kind !== 'local' || policy.mode !== 'local_streaming') continue
    if (!(item.size > 0 && item.size <= remaining)) continue
    remaining -= item.size
    paths.push(item.path)
  }
  return paths
}

function collectRowPaths(
  rowIndex: number,
  layout: LayoutLike,
  items: readonly Pick<BrowseItemPayload, 'path'>[],
): string[] {
  if (layout.mode === 'adaptive') {
    const rowData = layout.rows[rowIndex]
    return rowData ? rowData.items.map(({ originalIndex }) => items[originalIndex].path) : []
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
