import { useCallback, useLayoutEffect, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { ContextMenuAnchor, ContextMenuState, OpenFolderActions } from '../../lib/types'

type UseAppActionsParams = {
  multiSelectMode: boolean
  viewerPath: string | null
  selectedPaths: string[]
  setSelectedPaths: Dispatch<SetStateAction<string[]>>
}

type UseAppActionsResult = {
  ctx: ContextMenuState | null
  setCtx: Dispatch<SetStateAction<ContextMenuState | null>>
  openGridActions: (targetPath: string, anchor: ContextMenuAnchor) => void
  openViewerActions?: (anchor: ContextMenuAnchor) => void
  openFolderActions: OpenFolderActions
}

export function resolveGridActionPaths(selection: string[], targetPath: string): string[] {
  if (!selection.includes(targetPath)) return [targetPath]
  const unique = new Set(selection)
  unique.delete('')
  // Opening a menu on the current selection shouldn't reset selection feedback.
  return unique.size === selection.length ? selection : Array.from(unique)
}

export function useAppActions({
  multiSelectMode,
  viewerPath,
  selectedPaths,
  setSelectedPaths,
}: UseAppActionsParams): UseAppActionsResult {
  const [ctx, setCtx] = useState<ContextMenuState | null>(null)

  // A repeated button press dismisses its own menu. Context clicks always
  // reopen at the new pointer position, even on the same selection.
  const openMenu = useCallback((next: ContextMenuState) => {
    setCtx(current => current && 'trigger' in current.anchor && 'trigger' in next.anchor
      && current.anchor.trigger === next.anchor.trigger ? null : next)
  }, [])

  const openGridActions = useCallback((targetPath: string, anchor: ContextMenuAnchor) => {
    const paths = resolveGridActionPaths(selectedPaths, targetPath)
    // As with viewer previews, a menu outside the picks must leave their
    // order, range anchor and Inspector drafts intact.
    if (!multiSelectMode && selectedPaths.length <= 1 && paths !== selectedPaths) setSelectedPaths(paths)
    const triggerPath = 'trigger' in anchor ? targetPath : undefined
    openMenu({ anchor, kind: 'grid', payload: { paths, triggerPath } })
  }, [multiSelectMode, selectedPaths, setSelectedPaths, openMenu])

  const openFolderActions = useCallback<OpenFolderActions>((path, anchor, clippedLabel) => {
    openMenu({ anchor, kind: 'tree', payload: { path, clippedLabel } })
  }, [openMenu])

  // A deep link or a recently rated photo can be outside the gallery.
  // Resolve this menu against the photo on screen, never the grid picks.
  const openViewerActions = useCallback((anchor: ContextMenuAnchor) => {
    if (viewerPath) openMenu({ anchor, kind: 'viewer', payload: { paths: [viewerPath] } })
  }, [viewerPath, openMenu])
  useLayoutEffect(() => {
    if (ctx?.kind === 'viewer' && ctx.payload.paths[0] !== viewerPath) setCtx(null)
  }, [ctx, viewerPath])

  return {
    ctx,
    setCtx,
    openGridActions,
    openViewerActions: viewerPath ? openViewerActions : undefined,
    openFolderActions,
  }
}
