import type { GridGeometry } from './gridMediaWindow'
import { findAdaptiveRowIndex } from './virtualGridSession'

// Leave a little oversampling for text and fine detail. Keep the existing
// image through small resizes until it would actually need upscaling.
const COMPACT_TARGET = 205
const COMPACT_EDGE = 256
export type ThumbnailSize = 'compact' | 'either' | 'standard'

// The server sizes by the source's short edge. A covered portrait can need
// the entire width of a landscape tile, even when its height is much smaller.
export function thumbnailSize(
  source: { width: number; height: number }, width: number, height: number,
  fit?: 'contain', ratio = globalThis.devicePixelRatio || 1,
): ThumbnailSize {
  const short = Math.min(source.width, source.height)
  if (short > 0 && short <= COMPACT_EDGE) return 'either'
  const fitScale = fit === 'contain' ? Math.min : Math.max
  const projected = short > 0
    ? short * fitScale(width / source.width, height / source.height)
    : Math.max(width, height)
  const pixels = projected * ratio
  if (pixels > 0 && pixels <= COMPACT_TARGET) return 'compact'
  return pixels > COMPACT_EDGE ? 'standard' : 'either'
}

// Pending sorts and idle lookahead request photos before their cells mount.
export function canRequestCompact({ layout, items, pathToIndex }: GridGeometry, path: string): boolean {
  const index = pathToIndex.get(path)
  if (index === undefined) return false
  if (layout.mode === 'grid') {
    return thumbnailSize(items[index], layout.cellW, layout.mediaH) === 'compact'
  }
  const row = layout.rows[findAdaptiveRowIndex(layout.rows, index)]
  const cell = row?.items.find(item => item.originalIndex === index)
  return !!cell && thumbnailSize(items[index], cell.displayW, cell.displayH, cell.fit) === 'compact'
}
