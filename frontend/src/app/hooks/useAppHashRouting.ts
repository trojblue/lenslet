import { useCallback, useLayoutEffect, useState } from 'react'
import { useLatestRef } from '../../shared/hooks/useLatestRef'
import { readGalleryRoute } from '../routing/hash'

// A folder path and its query generation must change in the same render.
// A second generation after navigation would abort and reissue the first page.
export function useBrowseScope() {
  const [scope, setScope] = useState(() => ({
    current: readGalleryRoute().folderTarget,
    generation: 0,
    viewerEntryToken: 0,
  }))
  const setCurrent = useCallback((current: string, anchorViewer = false) => {
    setScope(previous => {
      const changed = previous.current !== current
      if (!changed && !anchorViewer) return previous
      return {
        current,
        generation: previous.generation + Number(changed),
        viewerEntryToken: previous.viewerEntryToken + Number(anchorViewer),
      }
    })
  }, [])
  const resetScope = useCallback((folder?: string) => {
    setScope(previous => ({ ...previous, current: folder ?? previous.current, generation: previous.generation + 1 }))
  }, [])
  return { ...scope, setCurrent, resetScope }
}

type UseAppHashRoutingParams = {
  current: string
  loaded: ReadonlyMap<string, number> | null
  setCurrent: (path: string, anchorViewer: boolean) => void
  syncHistorySelection: (path: string | null) => void
  bumpRestoreGridToSelectionToken: () => void
}

export function useAppHashRouting({
  current,
  loaded,
  setCurrent,
  syncHistorySelection,
  bumpRestoreGridToSelectionToken,
}: UseAppHashRoutingParams): void {
  const gallery = useLatestRef({ folder: current, loaded })
  const syncHistorySelectionRef = useLatestRef(syncHistorySelection)
  const bumpRestoreGridToSelectionTokenRef = useLatestRef(bumpRestoreGridToSelectionToken)

  useLayoutEffect(() => {
    const applyHash = () => {
      const { folderTarget, imageTarget, directViewer } = readGalleryRoute()
      syncHistorySelectionRef.current(imageTarget)
      // Forward can restore a viewer long after its page was discarded.
      // Reuse resident rows. A review of peer edits has its own order.
      const changedFolder = gallery.current.folder !== folderTarget
      const anchorViewer = !!imageTarget && !window.history.state?.updates
        && (directViewer || changedFolder || !gallery.current.loaded?.has(imageTarget))
      if (anchorViewer && changedFolder) bumpRestoreGridToSelectionTokenRef.current()
      setCurrent(folderTarget, anchorViewer)
    }

    // A traversal can change both search and hash. Ignore the later hash
    // event if popstate handled it or another destination superseded it.
    let lastTraversal: string | null = null
    const onPop = () => {
      lastTraversal = window.location.href
      applyHash()
    }
    const onHash = (event: HashChangeEvent) => {
      if (event.newURL !== window.location.href) return
      if (event.newURL !== lastTraversal) applyHash()
      lastTraversal = null
    }
    window.addEventListener('popstate', onPop)
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('hashchange', onHash)
    }
  }, [bumpRestoreGridToSelectionTokenRef, gallery, setCurrent, syncHistorySelectionRef])
}
