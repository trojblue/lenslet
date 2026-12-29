import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { normalizeSearchScopePath as normalizePath } from '../../api/search'
import type { GridScrollAnchor } from '../../features/browse/model/virtualGridSession'

export type FolderRestoreReason = 'resume' | 'filter'
export type SearchOrigin = { folder: string; order: string; position: GridScrollAnchor | null }

// Prefer the image even when its rank changed. If a peer removed it
// from the results, resume at its old rank or the new end of the list.
export function resumeFolderPosition(
  position: GridScrollAnchor | null,
  paths: readonly string[],
  windowOffset: number,
): GridScrollAnchor | null {
  if (!position || !paths.length) return position
  const index = Math.max(0, Math.min(position.index - windowOffset, paths.length - 1))
  if (paths[index] === position.path || paths.includes(position.path)) return position
  return { ...position, path: paths[index] }
}

// React Query owns folder data. This session only remembers where the user
// stopped in each folder, even when its leading image is on a later page.
export function createFolderPositions() {
  const positions = new Map<string, GridScrollAnchor>()
  return {
    // A tree click resumes the latest visit. Back and Forward can point
    // to an older visit, including one at the very top of the same folder.
    enter(folder: string, position: GridScrollAnchor | null) {
      if (position) positions.set(normalizePath(folder), position)
      else positions.delete(normalizePath(folder))
    },
    read(folder: string, reason: FolderRestoreReason = 'resume') {
      const position = positions.get(normalizePath(folder))
      // At the absolute start the reader expects the first result, even if a
      // wider filter puts hundreds of photos before the old leading image.
      if (reason === 'filter' && position?.index === 0 && position.offset <= 0) return null
      return position ?? null
    },
    save(folder: string, anchor: GridScrollAnchor, windowOffset: number) {
      const index = windowOffset + anchor.index
      // A small contiguous prefix reloads in full, so it keeps its first row.
      const windowStart = !windowOffset && index <= 2 * BACKEND_BROWSE_PAGE_SIZE
        ? 0 : windowOffset + anchor.windowStart
      positions.set(normalizePath(folder), { ...anchor, index, windowStart })
    },
    invalidateSubtree(folder: string, preserve?: string) {
      const root = normalizePath(folder)
      const current = preserve == null ? null : normalizePath(preserve)
      for (const path of positions.keys()) {
        if (path === current) continue
        if (root === '/' || path === root || path.startsWith(`${root}/`)) positions.delete(path)
      }
    },
  }
}
