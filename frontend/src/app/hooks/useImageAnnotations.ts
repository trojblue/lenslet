import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  bulkUpdateSidecars,
  holdSidecarWrites,
  pendingSidecarEdit,
  queueSidecarUpdate,
  type SyncStatus,
  useBlockedSidecarEdits,
  useHasUnsavedSidecars,
} from '../../api/items'
import { findVisibleGridCell, gridCellId, isGridCellPending } from '../../features/browse/model/gridFocus'
import type { InspectorRatingTarget } from '../../features/inspector/Inspector'
import type { BrowseItemPayload, StarRating } from '../../lib/types'
import { middleTruncate } from '../../lib/util'
import { useUnsavedChangesWarning } from '../../shared/hooks/useUnsavedChangesWarning'
import type { ActionFeedback } from '../model/actionFeedback'
import { annotationReview } from '../model/annotationReview'

type Options = {
  access: 'blocked' | 'read-only' | 'write'
  compact: boolean
  gridRef: RefObject<HTMLElement | null>
  syncStatus: SyncStatus
  reviewAfter: number
  setReviewAfter: (revision: number) => void
  sourceKey: string
  viewer: string | null
  viewerPending: boolean
  selectedPaths: string[]
  loaded: ReadonlyMap<string, number> | null
  setSelectedPaths: (paths: string[]) => void
  selectedItems: BrowseItemPayload[]
  showRight: boolean
  setRightOpen: (open: boolean) => void
  openViewer: (path: string, updates?: string[]) => void
  clearActionFeedback: () => void
}

type ReviewState = {
  issue: SyncStatus
  mode: 'opening' | 'focusing' | 'shown'
  target: string
}

function blocked(path: string) {
  const pending = pendingSidecarEdit(path)
  return !!(pending?.failed || pending?.conflict)
}

function ratingMessage(value: StarRating, count: number) {
  const rating = value ? `${value} ${value === 1 ? 'star' : 'stars'}` : 'Rating cleared'
  return count === 1 ? rating : `${rating} on ${count.toLocaleString()} images`
}

export function useImageAnnotations({
  access, compact, gridRef, syncStatus, reviewAfter, setReviewAfter,
  sourceKey, viewer, viewerPending, selectedPaths, selectedItems, showRight, setRightOpen,
  loaded, setSelectedPaths, openViewer, clearActionFeedback,
}: Options) {
  // The Inspector is lazy. A shortcut can start a save before its first mount.
  const unsaved = useHasUnsavedSidecars()
  useUnsavedChangesWarning(unsaved, holdSidecarWrites)
  const inspectorTarget = useRef<InspectorRatingTarget | null>(null)
  const [confirmation, setConfirmation] = useState<StarRating | 'read-only' | 'skipped'>()
  const [review, setReview] = useState<ReviewState>()
  // The queue keeps the first blocked path stable while other saves finish.
  // A dismissal covers this occurrence only, never the next failed retry.
  const path = access === 'write' ? syncStatus.reviewPath : undefined
  // Restoring a draft can reveal a peer conflict while the Inspector opens.
  // Carry the focus request across that check, never an earlier decision.
  const mode = review && review.target === path && (review.mode !== 'shown' || review.issue === syncStatus)
    ? review.mode : undefined
  const dismissed = (syncStatus.reviewRevision ?? 0) <= reviewAfter
  // A batch shows its oldest blocked photo first. Open a later failure by
  // itself so the user never acts on a different photo than the notice names.
  const { problems, revision } = useBlockedSidecarEdits()
  const current = !!path && (viewer ? viewer === path
    : selectedPaths.includes(path) && (selectedPaths.length === 1 || problems[0]?.[0] === path))
  const scope = useMemo(() => path ? annotationReview(
    path, problems, current ? selectedPaths : [],
    viewer || selectedPaths.length ? null : loaded,
  ) : null, [path, problems, current, selectedPaths, viewer, loaded])
  const reviewing = mode === 'opening' || mode === 'focusing'
  const focus = mode === 'focusing' ? review?.target : undefined
  const reviewPath = focus && showRight && access === 'write'
    && (viewer ? viewer === focus : selectedPaths.includes(focus)) ? focus : null

  useLayoutEffect(() => {
    if (mode === 'opening' && path) {
      setRightOpen(true)
      setReview({ issue: syncStatus, mode: 'focusing', target: path })
    } else if (review && (review.target !== path || (mode === 'focusing' && !reviewPath))) {
      // Closing the panel or leaving a cold photo cancels only the focus
      // request. The unsaved edit is still available for review.
      setReview(current => current === review ? undefined : current)
    }
  }, [mode, path, review, reviewPath, setRightOpen, syncStatus])

  useLayoutEffect(() => {
    if (!syncStatus.reviewRevision && reviewAfter) setReviewAfter(0)
  }, [syncStatus.reviewRevision, reviewAfter, setReviewAfter])

  useLayoutEffect(() => {
    if (current) setConfirmation(undefined)
  }, [current, path, syncStatus])

  // A lazy Inspector may finish mounting after the selection has settled.
  // Dismiss the matching notice in the commit that presents both decisions.
  function registerTarget(target: InspectorRatingTarget | null) {
    inspectorTarget.current = target
    if (!mode && current && path && showRight && target?.paths.includes(path) && target.reviewVisible()) {
      setReview({ issue: syncStatus, mode: 'shown', target: path })
    }
  }

  useLayoutEffect(() => {
    // A missed keystroke can precede the new image by a single frame.
    // Keep the warning through the handoff until another key or dismissal.
    setConfirmation(current => viewer && current === 'skipped' ? current : undefined)
  }, [viewer, selectedPaths, showRight])

  useLayoutEffect(() => { setConfirmation(undefined) }, [access, sourceKey])

  // Only the shortcut echo expires. The rating remains in the Inspector,
  // and a failed save keeps its own recovery action until resolved.
  useEffect(() => {
    if (confirmation === undefined) return
    const timer = window.setTimeout(() => setConfirmation(undefined), 2400)
    return () => window.clearTimeout(timer)
  }, [confirmation])

  // A peer can rate the same photo without changing the local selection.
  useLayoutEffect(() => {
    if (unsaved || confirmation === undefined || typeof confirmation === 'string') return
    if (selectedItems.some((item) => (item.star ?? null) !== confirmation)) setConfirmation(undefined)
  }, [confirmation, selectedItems, unsaved])

  function skipRating() {
    setConfirmation(access === 'read-only' ? 'read-only' : 'skipped')
  }

  function rate(value: StarRating, origin: 'shortcut' | 'inspector' = 'shortcut') {
    if (access === 'blocked') return
    if (viewer && (viewerPending || selectedPaths.length !== 1 || viewer !== selectedPaths[0])) {
      if (origin === 'shortcut') skipRating()
      return
    }
    if (!selectedPaths.length) return
    if (!viewer && origin === 'shortcut') {
      const focused = document.activeElement?.closest('[role="gridcell"]')
      if (focused?.ariaSelected === 'false' || isGridCellPending(focused)) return
      // Back can leave all picks on a different page. A gallery shortcut
      // needs a visible pick, even when it will rate the whole group.
      const cell = gridRef.current && findVisibleGridCell(gridRef.current, 'selection')
      if (!cell || isGridCellPending(cell)) return
      if (selectedPaths.length === 1 && cell.id !== gridCellId(selectedPaths[0])) return
    }
    if (access === 'read-only') {
      setConfirmation('read-only')
      return
    }
    // The Inspector may still present the previous photo. Its controls must
    // wait, but shortcuts belong to the settled gallery or decoded Viewer.
    const target = showRight ? inspectorTarget.current : null
    if (!target && origin === 'inspector') return
    const paths = target?.paths ?? selectedPaths
    const items = target?.items ?? selectedItems
    if (target && (paths.length !== selectedPaths.length || paths.some((path, i) => selectedPaths[i] !== path))) {
      if (origin === 'shortcut' && viewer) skipRating()
      return
    }
    // A decoded Viewer photo can be outside the gallery filter. The queue
    // reads its sidecar version before writing when there's no browse row.
    if (!viewer && !target && (items.length !== paths.length || paths.some((path, i) => items[i]?.path !== path))) return
    clearActionFeedback()
    setConfirmation(undefined)
    const blockedPath = paths.find(blocked)
    if (blockedPath) {
      // A shortcut belongs to the selection. The global notice may point
      // to an earlier failure in a different folder.
      setRightOpen(true)
      setReview({ issue: syncStatus, mode: 'focusing', target: blockedPath })
      return
    }

    if (!target?.ratingVisible()) setConfirmation(value)
    if (paths.length === 1) {
      const baseline = target?.sidecar ?? items.find((item) => item.path === paths[0])
      void queueSidecarUpdate(paths[0], { star: value }, baseline)
    } else {
      void bulkUpdateSidecars(paths, { star: value }, items)
    }
    return true
  }

  function dismiss() {
    setConfirmation(undefined)
    // Dismiss the complete count the user saw. A subsequent failure gets
    // its own notice, and Sync still offers every unresolved decision.
    if (syncStatus.reviewRevision) setReviewAfter(path ? revision : syncStatus.reviewRevision)
  }

  function onReview() {
    if (!path || !blocked(path) || reviewing || !scope) return
    setConfirmation(undefined)
    if (scope.picks) setSelectedPaths(scope.picks)
    else if (!current) openViewer(path, [path])
    setReview({ issue: syncStatus, mode: 'opening', target: path })
  }

  let notice: ActionFeedback | null = null
  const shown = mode === 'shown' && current && showRight && review?.target === path
  const action = path && scope && !reviewing
    ? { path, label: scope.label, detail: scope.detail, onReview } : undefined
  if (action && scope && !shown && !dismissed) {
    notice = {
      kind: scope.recovered ? 'status' : 'error',
      message: scope.message,
      shortMessage: compact && scope.message.length > 62 ? middleTruncate(scope.message, 62) : undefined,
      recovery: { label: action.label, run: action.onReview },
    }
  } else if (access === 'write' && !path && !dismissed && syncStatus.message) {
    // Changing the shared column requires an explicit choice in Settings.
    const message = syncStatus.message
    const shortMessage = compact && message.length > 62 ? middleTruncate(message, 62) : undefined
    notice = { kind: 'status', message, shortMessage }
  }
  return {
    rate: access === 'blocked' ? undefined : rate,
    skipRating,
    confirmation: confirmation === undefined || (viewerPending && viewer && typeof confirmation !== 'string') ? null
      : confirmation === 'skipped' ? 'Rating skipped. Try again.'
      : confirmation === 'read-only' ? 'Ratings are read-only' : ratingMessage(confirmation, selectedPaths.length),
    notice,
    dismiss,
    review: action,
    inspector: {
      ratingTarget: registerTarget,
      // A digit pressed on Rate all targets the Inspector's confirmed group.
      onRate: (value: StarRating, origin?: 'shortcut') =>
        rate(value, selectedPaths.length === 1 && origin ? origin : 'inspector'),
      reviewPath,
      onReviewed: () => setReview(reviewPath ? { issue: syncStatus, mode: 'shown', target: reviewPath } : undefined),
    },
  }
}
