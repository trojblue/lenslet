import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useEscapeCancel } from '../../shared/hooks/useEscapeCancel'
import { findVisibleGridCell, gridCellPath, KEYBOARD_FOCUS } from '../../features/browse/model/gridFocus'
import type { FocusGridCell } from './useGalleryFocus'
import type { PresentedBrowseSnapshot } from './useGridPresentation'

export type Destination = { kind: 'score'; value: number } | { kind: 'position'; index: number }

export interface GalleryJump {
  kind?: Destination['kind']
  start: (destination: Destination, keepSelection: boolean) => void
  finish: (accept: boolean) => void
  pending: boolean
  path: string | null
  error: Error | null
  orderChanged: boolean
}

export interface ViewerJump {
  path: string
  index: number
  count: number
  available: boolean
  limited?: { first: number; last: number }
  move: (index: number, destination?: string) => boolean
}

interface PositionInput {
  key: string
  index: number
  count: number
  viewer?: string
  target?: number
  error?: string
}

interface Options {
  gallery: PresentedBrowseSnapshot
  gridRef: RefObject<HTMLElement | null>
  positionBlocked: boolean
  jump: GalleryJump
  keepSelection: boolean
  membershipSettled: boolean
  overlayActive: boolean
  viewer: ViewerJump | null
  setSelectedPaths: (paths: string[]) => void
  rememberFocusedPath: (path: string) => void
  focusGridCell: FocusGridCell
  clearActionFeedback: () => void
  reportActionError: (action: string, error: unknown) => void
}

// A jump may finish after the user has started typing in Search. Only
// transfer focus if the original control or its gallery still owns it.
function ownsFocus(owner: Element | null) {
  const active = document.activeElement
  return active === owner || active === document.body || active?.matches('[data-browse-shell]')
}

export function useGalleryJump({
  gallery, gridRef, jump, keepSelection, membershipSettled, overlayActive, positionBlocked, viewer,
  setSelectedPaths, rememberFocusedPath, focusGridCell, clearActionFeedback, reportActionError,
}: Options) {
  const owner = useRef<Element | null>(null)
  const reveal = useCallback((path: string) => {
    rememberFocusedPath(path)
    if (!keepSelection) setSelectedPaths([path])
    if (ownsFocus(owner.current)) focusGridCell(path, { focusVisible: true })
    owner.current = null
  }, [focusGridCell, keepSelection, rememberFocusedPath, setSelectedPaths])

  const { start, finish, path, pending, error } = jump
  const onJumpToMetricValue = useCallback((value: number) => {
    if (gallery.retained || !gallery.metricRailKey) return
    clearActionFeedback()
    owner.current = document.activeElement
    start({ kind: 'score', value }, keepSelection)
  }, [gallery, start, keepSelection, clearActionFeedback])

  const [dialog, setDialog] = useState<PositionInput | null>(null)
  const seeking = dialog?.target != null
  const positionKey = !positionBlocked && (viewer?.available || (!overlayActive && gallery.filteredCount))
    ? gallery.targetKey : null
  if (dialog && !seeking && (dialog.key !== gallery.targetKey || dialog.viewer !== viewer?.path
      || (!dialog.viewer && !positionKey))) setDialog(null)
  const openPosition = useCallback(() => {
    if (!positionKey) return
    if (viewer) {
      setDialog({ key: positionKey, viewer: viewer.path, index: viewer.index, count: viewer.count })
      return
    }
    if (!gallery.filteredCount) return
    const grid = gridRef.current
    const cell = grid && findVisibleGridCell(grid, 'tab')
    const path = cell && gridCellPath(cell)
    const index = gallery.items.findIndex(item => item.path === path)
    setDialog({ key: positionKey, index: gallery.windowOffset + Math.max(0, index), count: gallery.filteredCount })
  }, [positionKey, viewer, gridRef, gallery.items, gallery.windowOffset, gallery.filteredCount])

  function closePosition() {
    if (seeking) finish(false)
    setDialog(null)
  }

  function goToPosition(index: number) {
    if (!dialog || seeking || !positionKey) return
    clearActionFeedback()
    if (viewer) {
      if (viewer.move(index)) return setDialog(null)
      if (viewer.limited) return
      // Keep the editor, original gallery and visit until the requested
      // window settles. Escape or a failed request can restore all three.
      setDialog({ ...dialog, target: index, error: undefined })
      start({ kind: 'position', index }, false)
      return
    }
    setDialog(null)
    owner.current = document.activeElement
    start({ kind: 'position', index }, keepSelection)
  }

  useLayoutEffect(() => {
    if (dialog?.viewer && jump.orderChanged) {
      if (pending) finish(false)
      reportActionError('Results changed', new Error('Go back to use the updated order.'))
      setDialog(null)
      return
    }
    if (dialog?.target != null) {
      if (!pending || !viewer || viewer.path !== dialog.viewer) {
        if (pending) finish(false)
        setDialog(null)
      } else if (error) {
        finish(false)
        setDialog({ ...dialog, target: undefined, error: 'Couldn’t load that position. Try again.' })
      } else if (membershipSettled && path) {
        const moved = gallery.filteredCount === dialog.count && viewer.move(dialog.target, path)
        finish(moved)
        if (!moved) reportActionError('Couldn’t go to that position', new Error('Results changed.'))
        setDialog(null)
      }
      return
    }
    if (!pending) {
      const prior = owner.current
      owner.current = null
      if (!overlayActive && prior instanceof HTMLInputElement &&
          prior.closest('[data-metric-rail]') && ownsFocus(prior)) prior.focus(KEYBOARD_FOCUS)
      return
    }
    if (error || overlayActive) {
      if (error) reportActionError(jump.kind === 'position' ? 'Couldn’t go to that position' : 'Couldn’t jump to that score', error)
      return finish(false)
    }
    if (membershipSettled && path) {
      reveal(path)
      return finish(true)
    }
  }, [pending, path, error, jump.kind, finish, overlayActive, membershipSettled, reportActionError, reveal,
    dialog, viewer, gallery.filteredCount, jump.orderChanged, seeking])

  useEscapeCancel(pending && !seeking, () => {
    if (!ownsFocus(owner.current)) return false
    finish(false)
  })

  return {
    onJumpToMetricValue,
    openPosition: positionKey ? openPosition : undefined,
    position: dialog && {
      index: dialog.index, count: dialog.count, onClose: closePosition, onGo: goToPosition,
      keepOpen: !!dialog.viewer, pending: seeking || !positionKey, error: dialog.error,
      limited: !seeking && viewer?.available ? viewer.limited : undefined,
    },
  }
}
