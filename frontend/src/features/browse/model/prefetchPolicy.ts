import { networkHints } from '../../../lib/networkHints'

export const VIEWER_FILE_PREFETCH_OFFSETS = [1, -1, 2, -2] as const
export const COMPARE_FILE_PREFETCH_OFFSETS = [-2, -1, 0, 1, 2, 3] as const

export const MAX_VIEWER_FILE_PREFETCH = VIEWER_FILE_PREFETCH_OFFSETS.length
export const MAX_COMPARE_FILE_PREFETCH = COMPARE_FILE_PREFETCH_OFFSETS.length

// A viewer window has four neighbors. Spend at most 4 MiB of reported
// original bytes and never probe a source just to discover its size.
const MAX_VIEWER_ORIGINAL_BYTES = 1024 * 1024

export function canPrefetchMedia(connection = networkHints()): boolean {
  return !connection?.saveData && !['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '')
}

export function canPrefetchViewerFile(
  context: 'viewer' | 'preview',
  size = 0,
  connection = networkHints(),
): boolean {
  if (!canPrefetchMedia(connection)) return false
  return context === 'preview' || (Number.isSafeInteger(size) && size > 0 && size <= MAX_VIEWER_ORIGINAL_BYTES)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function collectPrefetchPaths(
  paths: readonly string[],
  centerIndex: number,
  offsets: readonly number[],
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const offset of offsets) {
    const idx = centerIndex + offset
    if (idx < 0 || idx >= paths.length) continue
    const path = paths[idx]
    if (!path || seen.has(path)) continue
    seen.add(path)
    result.push(path)
  }
  return result
}

export function getViewerFilePrefetchPaths(
  itemPaths: readonly string[],
  index: number,
): string[] {
  if (index < 0 || index >= itemPaths.length) return []
  return collectPrefetchPaths(itemPaths, index, VIEWER_FILE_PREFETCH_OFFSETS)
}

export function getCompareFilePrefetchPaths(
  comparePaths: readonly string[],
  compareIndex: number,
): string[] {
  if (comparePaths.length < 2) return []
  const maxPairIndex = Math.max(0, comparePaths.length - 2)
  const clampedIndex = clamp(compareIndex, 0, maxPairIndex)
  return collectPrefetchPaths(comparePaths, clampedIndex, COMPARE_FILE_PREFETCH_OFFSETS)
}
