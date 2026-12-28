import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useEscapeCancel } from '../../shared/hooks/useEscapeCancel'
import { KEYBOARD_FOCUS } from '../../features/browse/model/gridFocus'
import { closestMetricPathForValue } from '../../features/browse/model/metricRail'
import type { FocusGridCell } from './useGalleryFocus'
import type { PresentedBrowseSnapshot } from './useGridPresentation'

export interface MetricJump {
  start: (value: number, keepSelection: boolean) => void
  finish: (accept: boolean) => void
  pending: boolean
  path: string | null
  error: Error | null
}

interface Options {
  gallery: PresentedBrowseSnapshot
  jump: MetricJump
  keepSelection: boolean
  membershipSettled: boolean
  overlayActive: boolean
  setSelectedPaths: (paths: string[]) => void
  rememberFocusedPath: (path: string) => void
  focusGridCell: FocusGridCell
  clearActionFeedback: () => void
  reportActionError: (action: string, error: unknown) => void
}

// A jump may finish after the user has started typing in Search. Only
// transfer focus if the rail or its temporarily inert gallery still owns it.
function ownsFocus(owner: Element | null) {
  const active = document.activeElement
  return active === owner || active === document.body || active?.matches('[data-browse-shell]')
}

export function useMetricNavigation({
  gallery, jump, keepSelection, membershipSettled, overlayActive,
  setSelectedPaths, rememberFocusedPath, focusGridCell, clearActionFeedback, reportActionError,
}: Options) {
  const [localTarget, setLocalTarget] = useState<string | null>(null)
  const owner = useRef<Element | null>(null)
  const reveal = useCallback((path: string) => {
    rememberFocusedPath(path)
    if (!keepSelection) setSelectedPaths([path])
    if (ownsFocus(owner.current)) focusGridCell(path, { focusVisible: true })
    owner.current = null
  }, [focusGridCell, keepSelection, rememberFocusedPath, setSelectedPaths])

  const { start, finish, path, pending, error } = jump
  const onJumpToMetricValue = useCallback((value: number) => {
    const { retained, metricRailKey, items, metricsFilteredItemsComplete } = gallery
    if (retained || !metricRailKey) return
    clearActionFeedback()
    owner.current = document.activeElement
    if (!metricsFilteredItemsComplete) return start(value, keepSelection)
    const closest = closestMetricPathForValue(items, metricRailKey, value, gallery.metricRailSortDir)
    if (closest) {
      reveal(closest)
      setLocalTarget(closest)
    }
  }, [gallery, start, keepSelection, clearActionFeedback, reveal])

  useLayoutEffect(() => {
    if (localTarget) setLocalTarget(null)
    if (!pending) {
      const prior = owner.current
      owner.current = null
      if (!overlayActive && prior instanceof HTMLInputElement &&
          prior.closest('[data-metric-rail]') && ownsFocus(prior)) prior.focus(KEYBOARD_FOCUS)
      return
    }
    if (error || overlayActive) {
      if (error) reportActionError('Couldn’t jump to that score', error)
      return finish(false)
    }
    if (membershipSettled && path) {
      reveal(path)
      return finish(true)
    }
  }, [pending, path, error, finish, localTarget, overlayActive, membershipSettled, reportActionError, reveal])

  useEscapeCancel(pending, () => {
    if (!ownsFocus(owner.current)) return false
    finish(false)
  })

  return { targetPath: path ?? localTarget, onJumpToMetricValue }
}
