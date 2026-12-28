import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  bulkUpdateSidecars,
  pendingSidecarEdit,
  queueSidecarUpdate,
  type SyncStatus,
  useHasUnsavedSidecars,
} from '../../api/items'
import type { InspectorRatingTarget } from '../../features/inspector/Inspector'
import { gridCell, hasVisibleGridSelection, isGridCellPending } from '../../features/browse/model/gridFocus'
import type { BrowseItemPayload, StarRating } from '../../lib/types'
import { useUnsavedChangesWarning } from '../../shared/hooks/useUnsavedChangesWarning'
import type { ActionFeedback } from '../model/actionFeedback'

type Options = {
  access: 'blocked' | 'read-only' | 'write'
  syncStatus: SyncStatus
  reviewAfter: number
  setReviewAfter: (revision: number) => void
  sourceKey: string
  viewer: string | null
  selectedPaths: string[]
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
  access, syncStatus, reviewAfter, setReviewAfter,
  sourceKey, viewer, selectedPaths, selectedItems, showRight, setRightOpen,
  openViewer, clearActionFeedback,
}: Options) {
  // The Inspector is lazy. A shortcut can start a save before its first mount.
  const unsaved = useHasUnsavedSidecars()
  useUnsavedChangesWarning(unsaved)
  const inspectorTarget = useRef<InspectorRatingTarget | null>(null)
  const [confirmation, setConfirmation] = useState<StarRating | 'read-only'>()
  const [review, setReview] = useState<ReviewState>()
  // The queue keeps the first blocked path stable while other saves finish.
  // A dismissal covers this occurrence only, never the next failed retry.
  const path = access === 'write' ? syncStatus.reviewPath : undefined
  const mode = review?.issue === syncStatus ? review.mode : undefined
  const dismissed = (syncStatus.reviewRevision ?? 0) <= reviewAfter
  // A batch shows its oldest blocked photo first. Open a later failure by
  // itself so the user never acts on a different photo than the notice names.
  const current = !!path && (viewer ? viewer === path
    : selectedPaths.includes(path) && !(reviewAfter && selectedPaths.length > 1))
  const reviewing = mode === 'opening' || mode === 'focusing'
  const focus = mode === 'focusing' ? review?.target : undefined
  const reviewPath = focus && showRight && access === 'write'
    && (viewer ? viewer === focus : selectedPaths.includes(focus)) ? focus : null

  useLayoutEffect(() => {
    if (mode === 'opening' && path) {
      setRightOpen(true)
      setReview({ issue: syncStatus, mode: 'focusing', target: path })
    } else if (mode === 'focusing' && !reviewPath) {
      // Closing the panel or leaving a cold photo cancels only the focus
      // request. The unsaved edit is still available for review.
      setReview(undefined)
    }
  }, [mode, path, reviewPath, setRightOpen, syncStatus])

  useLayoutEffect(() => {
    if (!syncStatus.reviewPath && reviewAfter) setReviewAfter(0)
  }, [syncStatus.reviewPath, reviewAfter, setReviewAfter])

  useLayoutEffect(() => {
    if (!current || !path) return
    setConfirmation(undefined)
    const target = inspectorTarget.current
    if (!mode && showRight && target?.paths.includes(path) && target.reviewVisible()) {
      setReview({ issue: syncStatus, mode: 'shown', target: path })
    }
  }, [current, path, mode, showRight, syncStatus])

  useLayoutEffect(() => {
    setConfirmation(undefined)
  }, [access, sourceKey, viewer, selectedPaths, showRight])

  // Only the shortcut echo expires. The rating remains in the Inspector,
  // and a failed save keeps its own recovery action until resolved.
  useEffect(() => {
    if (confirmation === undefined) return
    const timer = window.setTimeout(() => setConfirmation(undefined), 2400)
    return () => window.clearTimeout(timer)
  }, [confirmation])

  // A peer can rate the same photo without changing the local selection.
  useLayoutEffect(() => {
    if (unsaved || confirmation === undefined || confirmation === 'read-only') return
    if (selectedItems.some((item) => (item.star ?? null) !== confirmation)) setConfirmation(undefined)
  }, [confirmation, selectedItems, unsaved])

  function rate(value: StarRating, origin: 'shortcut' | 'inspector' = 'shortcut') {
    if (access === 'blocked' || !selectedPaths.length) return
    if (viewer && (selectedPaths.length !== 1 || viewer !== selectedPaths[0])) return
    if (!viewer && origin === 'shortcut') {
      const focused = document.activeElement?.closest('[role="gridcell"]')
      if (focused?.ariaSelected === 'false' || isGridCellPending(focused)) return
      // A keyboard jump can change selection before its row mounts. Do not
      // rate a single photo that the gallery has not brought into view.
      if (selectedPaths.length === 1) {
        const [path] = selectedPaths
        if (!hasVisibleGridSelection(path) || isGridCellPending(gridCell(path))) return
      }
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
    if (target && (paths.length !== selectedPaths.length || paths.some((path, i) => selectedPaths[i] !== path))) return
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
  }

  function dismiss() {
    setConfirmation(undefined)
    if (syncStatus.reviewRevision) setReviewAfter(syncStatus.reviewRevision)
  }

  function onReview() {
    if (!path || !blocked(path) || reviewing) return
    setConfirmation(undefined)
    if (!current) openViewer(path, [path])
    setReview({ issue: syncStatus, mode: 'opening', target: path })
  }

  let notice: ActionFeedback | null = null
  const shown = mode === 'shown' && current && showRight && review?.target === path
  if (path && !reviewing && !shown && !dismissed) {
    notice = { kind: 'error', message: `Unsaved edits for ${path}`, onReview }
  }
  return {
    rate: access === 'blocked' ? undefined : rate,
    confirmation: confirmation === undefined ? null
      : confirmation === 'read-only' ? 'Ratings are read-only' : ratingMessage(confirmation, selectedPaths.length),
    notice,
    dismiss,
    review: path && !reviewing ? { path, onReview } : undefined,
    inspector: {
      ratingTarget: inspectorTarget,
      onRate: (value: StarRating) => rate(value, 'inspector'),
      reviewPath,
      onReviewed: () => setReview(reviewPath ? { issue: syncStatus, mode: 'shown', target: reviewPath } : undefined),
    },
  }
}
