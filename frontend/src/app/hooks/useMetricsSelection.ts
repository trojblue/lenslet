import { useLayoutEffect, useMemo, useRef } from 'react'
import { useItemDetail } from '../../api/items'
import type { FacetSelection } from '../../features/metrics/model/facetPresentation'
import type { BrowseItemPayload } from '../../lib/types'

interface MetricsSelectionOptions {
  active: boolean
  viewer: string | null
  viewerCurrent: boolean
  scope: string
  item?: BrowseItemPayload
  selectedPaths: string[]
  selectedItems: BrowseItemPayload[]
  membershipSettled: boolean
  projectionFailed: boolean
  scoreKey: string | null
}

// A range edit can exclude the open image from the gallery. Keep the chart
// bound to the presented photo without putting it back in the grid selection.
// An out-of-window or unprojected photo can use the scoped item detail.
export function useMetricsSelection({
  active, viewer, viewerCurrent, scope, item, selectedPaths, selectedItems,
  membershipSettled, projectionFailed, scoreKey,
}: MetricsSelectionOptions) {
  // On return the gallery can still be checking the displayed photo against
  // the full order. Keep its scoped detail until a row or exclusion settles.
  const needsDetail = projectionFailed || (!membershipSettled && !selectedItems.length)
  const path = viewer ?? (needsDetail && selectedPaths.length === 1 ? selectedPaths[0] : null)
  const row = projectionFailed ? undefined : item
  const lookup = active && path && !row ? path : ''
  const detail = useItemDetail(lookup, !!lookup, scope)
  const photo = row ?? detail.data
  const current = useMemo<FacetSelection>(() => {
    // Never infer missing values or fan out detail requests for a group.
    if (!path) return projectionFailed && selectedPaths.length ? 'error' : selectedItems
    if (photo?.path !== path) return detail.isError ? 'error' : 'pending'
    // Detail has the raw fields. Only the matching browse row has the applied score.
    const source = item ?? selectedItems[0]
    if (projectionFailed && scoreKey && source?.path === path) {
      const score = source.metrics?.[scoreKey]
      if (score != null) return [{ ...photo, metrics: { ...photo.metrics, [scoreKey]: score } }]
    }
    return [photo]
  }, [path, projectionFailed, selectedPaths.length, selectedItems, photo, detail.isError, item, scoreKey])

  const last = useRef<{ scope: string; selection: FacetSelection }>()
  const previous = last.current?.scope === scope ? last.current.selection : undefined
  const presenting = !viewer || viewerCurrent
  const samePhoto = Array.isArray(previous) && previous.length === 1 && previous[0].path === path
  const retain = !presenting || (current === 'pending' && samePhoto && !projectionFailed)
  const selection = retain && previous ? previous : current
  useLayoutEffect(() => {
    if (presenting) last.current = { scope, selection }
  }, [scope, selection, presenting])

  return { selection, waitForSelection: !!lookup && !presenting && current === 'pending' }
}
