import type { AdaptiveRow } from './adaptive'
import type { VirtualGridLayout } from './virtualGridLayout'
import { findAdaptiveRowIndex } from './virtualGridSession'

type GridNavigation = {
  layout: VirtualGridLayout
  count: number
  index: number
  key: string
  boundary: boolean
  viewportHeight: number
  gap: number
}

function rowCenter(row: AdaptiveRow, index: number, gap: number): number {
  let x = 0
  for (const image of row.items) {
    if (image.originalIndex === index) return x + image.displayW / 2
    x += image.displayW + gap
  }
  return x
}

function closestIndex(row: AdaptiveRow, center: number, gap: number): number {
  let x = 0
  let best = row.items[0].originalIndex
  let distance = Infinity
  for (const image of row.items) {
    const delta = Math.abs(x + image.displayW / 2 - center)
    if (delta < distance) {
      best = image.originalIndex
      distance = delta
    }
    x += image.displayW + gap
  }
  return best
}

// Leave one row of context between pages. A single oversized photo is still
// navigable. Measure only crossed rows, including in a justified layout.
function advanceRow(layout: VirtualGridLayout, row: number, delta: number, pageHeight: number): number {
  const count = layout.mode === 'grid' ? layout.rowCount : layout.rows.length
  const height = (i: number) => layout.mode === 'grid' ? layout.rowH : layout.rows[i].height
  if (row + delta < 0 || row + delta >= count) return row
  let target = row + delta
  let used = height(row) + height(target)
  while (target + delta >= 0 && target + delta < count && used + height(target + delta) <= pageHeight) {
    target += delta
    used += height(target)
  }
  return target
}

// Work in the current virtual layout. A full per-photo map of centers would
// be rebuilt on every resize, even if the user never presses an arrow.
export function getGridNavigationIndex({
  layout, count, index, key, boundary, viewportHeight, gap,
}: GridNavigation): number | null {
  if (index < 0 || index >= count) return null
  const last = count - 1
  const normalized = key.toLowerCase()
  if (key === 'ArrowLeft' || normalized === 'a') return Math.max(0, index - 1)
  if (key === 'ArrowRight' || normalized === 'd') return Math.min(last, index + 1)
  if (boundary && key === 'Home') return 0
  if (boundary && key === 'End') return last

  const down = key === 'PageDown' || key === 'ArrowDown' || normalized === 's'
  const up = key === 'PageUp' || key === 'ArrowUp' || normalized === 'w'
  if (!down && !up && key !== 'Home' && key !== 'End') return null
  const row = layout.mode === 'grid'
    ? Math.floor(index / layout.columns)
    : findAdaptiveRowIndex(layout.rows, index)
  const pageHeight = key === 'PageUp' || key === 'PageDown' ? viewportHeight : 0
  if (layout.mode === 'grid') {
    const start = row * layout.columns
    if (key === 'Home') return start
    if (key === 'End') return Math.min(last, start + layout.columns - 1)
    const target = advanceRow(layout, row, down ? 1 : -1, pageHeight)
    return Math.min(last, target * layout.columns + index - start)
  }
  const current = layout.rows[row]
  if (!current) return null
  if (key === 'Home') return current.items[0].originalIndex
  if (key === 'End') return current.items[current.items.length - 1].originalIndex
  const target = advanceRow(layout, row, down ? 1 : -1, pageHeight)
  if (target === row) return index
  return closestIndex(layout.rows[target], rowCenter(current, index, gap), gap)
}
