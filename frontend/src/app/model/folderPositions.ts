import { normalizeSearchScopePath as normalizePath } from '../../api/search'
import type { GridScrollAnchor } from '../../features/browse/model/virtualGridSession'

export type FolderRestoreReason = 'resume' | 'filter'

// React Query owns folder data. This session only remembers where the user
// stopped in each folder, even when its leading image is on a later page.
export function createFolderPositions() {
  const positions = new Map<string, GridScrollAnchor>()
  return {
    read(folder: string, reason: FolderRestoreReason = 'resume') {
      const position = positions.get(normalizePath(folder))
      // At the absolute start the reader expects the first result, even if a
      // wider filter puts hundreds of photos before the old leading image.
      if (reason === 'filter' && position?.index === 0 && position.offset === 0) return null
      return position ?? null
    },
    save(folder: string, anchor: GridScrollAnchor, windowOffset: number) {
      positions.set(normalizePath(folder), { ...anchor, index: windowOffset + anchor.index })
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
