import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { findVisibleGridCell, KEYBOARD_FOCUS, restoreGridFocusAfterLayout } from '../../features/browse/model/gridFocus'

type FocusPath = string | null | undefined
export type FocusGridCell = (path: FocusPath, options?: { focusVisible: boolean }) => void
type FocusRequest = {
  path: FocusPath
  owner: Element | null
  focusVisible: boolean
}

export function useGalleryFocus(gridRef: RefObject<HTMLElement | null>, retained: boolean) {
  const pending = useRef<FocusRequest | null>(null)
  const focusGridTabStop = useCallback(() => {
    const grid = gridRef.current
    if (!grid) return
    const target = grid.matches('[aria-disabled="true"], [inert]')
      ? grid.closest<HTMLElement>('[data-browse-shell]')
      : findVisibleGridCell(grid, 'tab') ?? grid
    target?.focus({ preventScroll: true })
  }, [gridRef])

  // Request the destination together with the navigation or selection change.
  // Its virtual row and the overlay's inert boundary update in the next commit.
  const focusGridCell = useCallback<FocusGridCell>((path, options) => {
    const owner = document.activeElement
    const focusVisible = options?.focusVisible ?? !!owner?.matches(':focus-visible')
    pending.current = { path, owner, focusVisible }
  }, [])

  // An inert gallery parks focus on its landmark until the requested rows
  // arrive. Leave it alone if the user has since moved to another control.
  useLayoutEffect(() => {
    const grid = gridRef.current
    if (grid && !retained && !pending.current && document.activeElement?.matches('[data-browse-shell]')) {
      restoreGridFocusAfterLayout(grid, false)
    }
  }, [gridRef, retained])

  useLayoutEffect(() => {
    const request = pending.current
    if (!request) return
    // Run after layout effects have restored the viewport but before paint.
    // A newer navigation or explicit focus choice wins.
    queueMicrotask(() => {
      if (pending.current !== request) return
      pending.current = null
      const grid = gridRef.current
      if (!grid || grid.parentElement?.closest('[inert]')) return
      const active = document.activeElement
      // Closing a temporary panel returns to its opener automatically. An
      // explicit destination from inside that panel takes priority.
      const pane = request.owner?.closest('.sidebar-pane')
      const returnedToOpener = pane && active?.getAttribute('aria-controls') === pane.id
      if (active && active !== request.owner && active !== document.body && !returnedToOpener &&
          !active.matches('[data-toolbar-control="compare"], [data-browse-shell]')) return
      if (grid.hasAttribute('inert')) return focusGridTabStop()
      const cell = request.path
        ? findVisibleGridCell(grid, 'tab', request.path)
        : findVisibleGridCell(grid, 'selection')
      if (cell) return cell.focus(request.focusVisible ? KEYBOARD_FOCUS : { preventScroll: true })

      // Compare may have been opened after scrolling past the selection.
      // Returning to its control preserves the current gallery position.
      const compare = !request.path && document.querySelector<HTMLElement>('[data-toolbar-control="compare"]:enabled')
      if (compare && compare.getClientRects().length) compare.focus({ preventScroll: true })
      else focusGridTabStop()
    })
  })

  return { focusGridTabStop, focusGridCell }
}
