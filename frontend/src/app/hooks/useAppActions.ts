import { useCallback, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { ContextMenuState, OpenFolderActions } from '../../lib/types'

type UseAppActionsParams = {
  multiSelectMode: boolean
  selectedPaths: string[]
  setSelectedPaths: Dispatch<SetStateAction<string[]>>
}

type UseAppActionsResult = {
  ctx: ContextMenuState | null
  setCtx: Dispatch<SetStateAction<ContextMenuState | null>>
  openGridActions: (targetPath: string, anchor: { x: number; y: number }) => void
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
  selectedPaths,
  setSelectedPaths,
}: UseAppActionsParams): UseAppActionsResult {
  const [ctx, setCtx] = useState<ContextMenuState | null>(null)

  const openGridActions = useCallback((targetPath: string, anchor: { x: number; y: number }) => {
    const paths = resolveGridActionPaths(selectedPaths, targetPath)
    // As with viewer previews, a menu outside the picks must leave their
    // order, range anchor and Inspector drafts intact.
    if (!multiSelectMode && selectedPaths.length <= 1 && paths !== selectedPaths) setSelectedPaths(paths)
    setCtx({ x: anchor.x, y: anchor.y, kind: 'grid', payload: { paths } })
  }, [multiSelectMode, selectedPaths, setSelectedPaths])

  const openFolderActions = useCallback<OpenFolderActions>((path, { x, y }, clippedLabel) => {
    setCtx({ x, y, kind: 'tree', payload: { path, clippedLabel } })
  }, [])

  return {
    ctx,
    setCtx,
    openGridActions,
    openFolderActions,
  }
}
