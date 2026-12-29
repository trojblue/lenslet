import { useLayoutEffect, useMemo, useRef } from 'react'
import { useItemDetail } from '../../api/items'
import { withAppliedScore } from '../../features/metrics/model/derivedMetric'
import type { FacetSelection } from '../../features/metrics/model/facetPresentation'
import type { BrowseItemPayload, ScoreProjectionStatus } from '../../lib/types'

interface MetricsSelectionOptions {
  active: boolean
  viewer: string | null
  viewerCurrent: boolean
  scope: string
  item?: BrowseItemPayload
  selectedPaths: string[]
  selectedItems: BrowseItemPayload[]
  membershipSettled: boolean
  projected: boolean
  projectionFailed: boolean
  projectionStatus?: ScoreProjectionStatus
  scoreKey: string | null
}

// A range edit can exclude the open image from the gallery. Keep the chart
// bound to the presented photo without putting it back in the grid selection.
// An out-of-window or unprojected photo can use the scoped item detail.
export function useMetricsSelection({
  active, viewer, viewerCurrent, scope, item, selectedPaths, selectedItems,
  membershipSettled, projected, projectionFailed, projectionStatus, scoreKey,
}: MetricsSelectionOptions) {
  // On return the gallery can still be checking the displayed photo against
  // the full order. Keep its scoped detail until a row or exclusion settles.
  const unprojected = projectionFailed || !projected
  const needsDetail = unprojected || (!membershipSettled && !selectedItems.length)
  const path = viewer ?? (needsDetail && selectedPaths.length === 1 ? selectedPaths[0] : null)
  const row = unprojected ? undefined : item
  const lookup = active && path && !row && (viewerCurrent || projectionStatus !== 'pending') ? path : ''
  const detail = useItemDetail(lookup, !!lookup, scope)
  const photo = row ?? detail.data
  const current = useMemo<FacetSelection>(() => {
    // Never infer missing values or fan out detail requests for a group.
    if (!path) {
      if (projectionFailed && selectedPaths.length) return 'error'
      if (!membershipSettled && selectedPaths.length > 1) return 'pending'
      return { items: selectedItems }
    }
    if (photo?.path !== path) return detail.isError ? 'error' : 'pending'
    // The Inspector's detail includes all source fields. Only the gallery
    // can supply the score normalized over this particular result.
    const value = unprojected ? withAppliedScore(photo, item ?? selectedItems[0], scoreKey) : photo
    return { items: [value], scoreStatus: projectionStatus }
  }, [
    path, projectionFailed, unprojected, projectionStatus, selectedPaths.length, membershipSettled,
    selectedItems, photo, detail.isError, item, scoreKey,
  ])

  const last = useRef<{ scope: string; active: boolean; selection: FacetSelection }>()
  const previous = active && last.current?.active && last.current.scope === scope ? last.current.selection : undefined
  const presenting = !viewer || viewerCurrent
  // A different field can finish its chart before the same photo has
  // its full detail. Never interpret the previous row's omitted key as
  // missing. A group projection likewise belongs to the incoming rows.
  const pending = current === 'pending' && !projectionFailed && typeof previous === 'object'
    && previous.items.length > 0 && (!viewer || previous.items[0].path === viewer)
  const selection = (!presenting || pending) && previous ? previous : current
  useLayoutEffect(() => {
    if (presenting) last.current = { scope, active, selection }
  }, [scope, active, selection, presenting])

  return {
    selection, retainFields: pending && !projected,
    waitForSelection: !!lookup && !presenting && current === 'pending',
  }
}
