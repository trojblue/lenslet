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
  const setCurrent = useCallback((current: string, directViewer = false) => {
    setScope(previous => {
      const changed = previous.current !== current
      if (!changed && !directViewer) return previous
      // A link can also land beyond the first page of the current folder.
      return {
        current,
        generation: previous.generation + Number(changed),
        viewerEntryToken: previous.viewerEntryToken + Number(directViewer),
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
  setCurrent: (path: string, directViewer: boolean) => void
  syncHistorySelection: (path: string | null) => void
  bumpRestoreGridToSelectionToken: () => void
}

export function useAppHashRouting({
  current,
  setCurrent,
  syncHistorySelection,
  bumpRestoreGridToSelectionToken,
}: UseAppHashRoutingParams): void {
  const currentRef = useLatestRef(current)
  const syncHistorySelectionRef = useLatestRef(syncHistorySelection)
  const bumpRestoreGridToSelectionTokenRef = useLatestRef(bumpRestoreGridToSelectionToken)

  useLayoutEffect(() => {
    const applyHash = () => {
      const { folderTarget, imageTarget, directViewer } = readGalleryRoute()
      syncHistorySelectionRef.current(imageTarget)
      // A folder traversal resumes its viewport. Only a linked photo can
      // override it, including when Back cancels a pending folder change.
      if (imageTarget && !window.history.state?.updates && currentRef.current !== folderTarget) {
        bumpRestoreGridToSelectionTokenRef.current()
      }
      setCurrent(folderTarget, directViewer)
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
  }, [bumpRestoreGridToSelectionTokenRef, currentRef, setCurrent, syncHistorySelectionRef])
}
