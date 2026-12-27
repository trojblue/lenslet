import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BrowseItemPayload } from '../../lib/types'
import { createFieldRecord } from '../../lib/metrics'
import type {
  MetricRailHistogram,
  MetricRailState,
} from '../../features/browse/model/metricRail'
import { useGridMedia, type GridMedia } from '../../features/browse/hooks/useGridMedia'
import type { GridStatus } from '../model/loadingState'
import { browseEntityStore, indexBrowseItems } from '../model/browseEntityStore'
import { useBrowseEntityVersion } from './useBrowseEntities'

export const GRID_PRESENTATION_GRACE_MS = 800

export type GridPresentationPhase = 'steady' | 'grace' | 'loading'

// Keep gallery controls and selection on the same identity as the rows.
// Only the rendered value is retained. Requests still follow the target.
export function usePresentedValue<T>(current: T, retained: boolean): T {
  const last = useRef(current)
  useLayoutEffect(() => {
    if (!retained) last.current = current
  }, [current, retained])
  return retained ? last.current : current
}

export type PresentedBrowseSnapshot = {
  targetKey: string | null
  requestedTargetKey: string
  resetKey: string
  epoch: number
  membershipPaths: string[]
  ratingPaths: string[]
  items: BrowseItemPayload[]
  ratingItems: BrowseItemPayload[]
  filteredCount: number | null
  scopeTotal: number | null
  windowOffset: number
  metricsPopulationItemsComplete: boolean
  metricsFilteredItemsComplete: boolean
  metricRailState: MetricRailState
  metricRailHistogram: MetricRailHistogram | null
  metricRailKey: string | null
  metricRailSortDir: 'asc' | 'desc'
  phase: GridPresentationPhase
  retained: boolean
}

export type BrowseSnapshotTarget = {
  targetKey: string
  resetKey: string
  membershipPaths: string[]
  ratingPaths: string[]
  filteredCount: number
  scopeTotal: number
  windowOffset: number
  metricsPopulationItemsComplete: boolean
  metricsFilteredItemsComplete: boolean
  metricRailState: MetricRailState
  metricRailHistogram: MetricRailHistogram | null
  metricRailKey: string | null
  metricRailSortDir: 'asc' | 'desc'
  settled: boolean
  statusKind: GridStatus['kind']
}

export type CommittedBrowseSnapshot = Omit<
  PresentedBrowseSnapshot,
  'requestedTargetKey' | 'items' | 'ratingItems' | 'phase' | 'retained'
>

type ResolvedBrowseSnapshot = Omit<PresentedBrowseSnapshot, 'items' | 'ratingItems'>

type PageDirection = 'before' | 'after'

// An extension leaves today's page usable while preparing a new neighbor.
// A live replacement can change what an action on that page would mean.
export function galleryWindowChange(
  previous: Pick<CommittedBrowseSnapshot, 'membershipPaths' | 'windowOffset'>,
  paths: readonly string[],
  offset: number,
): PageDirection | 'same' | 'replace' {
  const before = previous.membershipPaths
  const start = previous.windowOffset - offset
  const added = paths.length - before.length
  if (!before.length || added < 0 || (start !== 0 && start !== added)) return 'replace'
  if (before !== paths && !before.every((path, index) => paths[start + index] === path)) return 'replace'
  if (!added) return 'same'
  return start ? 'before' : 'after'
}

function targetSnapshot(
  target: BrowseSnapshotTarget,
  previous: CommittedBrowseSnapshot | null,
): CommittedBrowseSnapshot {
  const sameIdentity = previous?.targetKey === target.targetKey
    && previous.resetKey === target.resetKey
  const countsReady = target.settled
  const browseFailed = target.statusKind === 'failed'
    || target.statusKind === 'unsupported'
  return {
    targetKey: target.targetKey,
    resetKey: target.resetKey,
    epoch: sameIdentity ? previous.epoch : (previous?.epoch ?? 0) + 1,
    membershipPaths: target.membershipPaths,
    ratingPaths: target.ratingPaths,
    filteredCount: countsReady ? target.filteredCount : null,
    scopeTotal: countsReady ? target.scopeTotal : null,
    windowOffset: countsReady ? target.windowOffset : 0,
    metricsPopulationItemsComplete: countsReady && target.metricsPopulationItemsComplete,
    metricsFilteredItemsComplete: countsReady && target.metricsFilteredItemsComplete,
    metricRailState: browseFailed ? 'error' : countsReady ? target.metricRailState : 'pending',
    metricRailHistogram: countsReady ? target.metricRailHistogram : null,
    metricRailKey: browseFailed ? null : target.metricRailKey,
    metricRailSortDir: target.metricRailSortDir,
  }
}

export function resolvePresentedBrowseSnapshot({
  target,
  previous,
  expiredTargetKey,
}: {
  target: BrowseSnapshotTarget
  previous: CommittedBrowseSnapshot | null
  expiredTargetKey: string | null
}): ResolvedBrowseSnapshot {
  const pending = !target.settled
    && target.statusKind !== 'failed'
    && target.statusKind !== 'unsupported'
  if (!pending) {
    return {
      ...targetSnapshot(target, previous),
      requestedTargetKey: target.targetKey,
      phase: 'steady',
      retained: false,
    }
  }

  // Empty and failed results also own a settled count and recovery action.
  if (previous?.resetKey === target.resetKey) {
    return {
      ...previous,
      requestedTargetKey: target.targetKey,
      phase: expiredTargetKey === target.targetKey ? 'loading' : 'grace',
      retained: true,
    }
  }

  return {
    targetKey: null,
    requestedTargetKey: target.targetKey,
    resetKey: target.resetKey,
    epoch: previous?.epoch ?? 0,
    membershipPaths: [],
    ratingPaths: [],
    filteredCount: null,
    scopeTotal: null,
    windowOffset: 0,
    metricsPopulationItemsComplete: false,
    metricsFilteredItemsComplete: false,
    metricRailState: 'pending',
    metricRailHistogram: null,
    metricRailKey: null,
    metricRailSortDir: target.metricRailSortDir,
    phase: 'loading',
    retained: false,
  }
}

function committedSnapshot(snapshot: ResolvedBrowseSnapshot): CommittedBrowseSnapshot {
  return {
    targetKey: snapshot.targetKey,
    resetKey: snapshot.resetKey,
    epoch: snapshot.epoch,
    membershipPaths: snapshot.membershipPaths,
    ratingPaths: snapshot.ratingPaths,
    filteredCount: snapshot.filteredCount,
    scopeTotal: snapshot.scopeTotal,
    windowOffset: snapshot.windowOffset,
    metricsPopulationItemsComplete: snapshot.metricsPopulationItemsComplete,
    metricsFilteredItemsComplete: snapshot.metricsFilteredItemsComplete,
    metricRailState: snapshot.metricRailState,
    metricRailHistogram: snapshot.metricRailHistogram,
    metricRailKey: snapshot.metricRailKey,
    metricRailSortDir: snapshot.metricRailSortDir,
  }
}

export function overlayLiveBrowseEntity(
  base: BrowseItemPayload | undefined,
  live: BrowseItemPayload | undefined,
): BrowseItemPayload | undefined {
  if (!base) return live
  if (!live || base === live) return base
  const metrics = createFieldRecord(base.metrics)
  for (const key of base.mutable_metric_keys ?? []) delete metrics[key]
  for (const key of live.mutable_metric_keys ?? []) {
    const value = live.metrics?.[key]
    if (value != null) metrics[key] = value
  }
  return {
    ...base,
    version: live.version,
    star: live.star,
    notes: live.notes,
    tags: live.tags,
    metrics: Object.keys(metrics).length ? metrics : undefined,
    mutable_metric_keys: live.mutable_metric_keys,
  }
}

function useLivePresentedItems(
  snapshot: ResolvedBrowseSnapshot,
  presentedItemsByPath: ReadonlyMap<string, BrowseItemPayload>,
): { items: BrowseItemPayload[]; ratingItems: BrowseItemPayload[] } {
  const subscribedPaths = useMemo(
    () => snapshot.membershipPaths === snapshot.ratingPaths
      ? snapshot.membershipPaths
      : [...snapshot.membershipPaths, ...snapshot.ratingPaths],
    [snapshot.membershipPaths, snapshot.ratingPaths],
  )
  const version = useBrowseEntityVersion(subscribedPaths, presentedItemsByPath)
  return useMemo(() => {
    const resolve = (paths: string[]) => {
      const result: BrowseItemPayload[] = []
      for (const path of paths) {
        const item = overlayLiveBrowseEntity(presentedItemsByPath.get(path), browseEntityStore.get(path))
        if (item) result.push(item)
      }
      return result
    }
    const items = resolve(snapshot.membershipPaths)
    const ratingItems = snapshot.ratingPaths === snapshot.membershipPaths ? items : resolve(snapshot.ratingPaths)
    return { items, ratingItems }
  }, [
    snapshot.membershipPaths,
    snapshot.ratingPaths,
    presentedItemsByPath,
    version,
  ])
}

export function useGridPresentation({
  targetKey,
  resetKey,
  targetItems,
  targetRatingItems,
  targetFilteredCount,
  targetScopeTotal,
  targetWindowOffset,
  targetMetricsPopulationItemsComplete,
  targetMetricsFilteredItemsComplete,
  targetMetricRailState,
  targetMetricRailHistogram,
  targetMetricRailKey,
  targetMetricRailSortDir,
  targetSettled: dataSettled,
  waitForDetails,
  prepareOnEntry,
  searchPending,
  targetStatus,
}: {
  targetKey: string
  resetKey: string
  targetItems: BrowseItemPayload[]
  targetRatingItems: BrowseItemPayload[]
  targetFilteredCount: number
  targetScopeTotal: number
  targetWindowOffset: number
  targetMetricsPopulationItemsComplete: boolean
  targetMetricsFilteredItemsComplete: boolean
  targetMetricRailState: MetricRailState
  targetMetricRailHistogram: MetricRailHistogram | null
  targetMetricRailKey: string | null
  targetMetricRailSortDir: 'asc' | 'desc'
  targetSettled: boolean
  waitForDetails: boolean
  prepareOnEntry: boolean
  searchPending: boolean
  targetStatus: GridStatus
}): PresentedBrowseSnapshot & { media: GridMedia; preparingPage: PageDirection | null } {
  const committedRef = useRef<CommittedBrowseSnapshot | null>(null)
  const targetByPath = useMemo(
    () => indexBrowseItems(targetRatingItems, targetItems),
    [targetRatingItems, targetItems],
  )
  const committedItemsRef = useRef(targetByPath)
  const latestTargetKeyRef = useRef(targetKey)
  const [expiredTargetKey, setExpiredTargetKey] = useState<string | null>(null)
  latestTargetKeyRef.current = targetKey

  // During debounce the currently presented query still owns its controls.
  // A different result that finishes in this interval is already superseded,
  // including an empty result or a request that ends in an error.
  const previous = committedRef.current
  const superseded = searchPending && (previous?.targetKey !== targetKey || previous.resetKey !== resetKey)
  const targetSettled = dataSettled && !superseded
  const statusKind = superseded ? 'loading' : targetStatus.kind
  // Browse pages share one ordered set. Similarity keeps a wider population
  // for rating filters even when only a subset is shown in the gallery.
  const membershipPaths = useMemo(() => targetItems.map(item => item.path), [targetItems])
  const ratingPaths = useMemo(
    () => targetRatingItems === targetItems ? membershipPaths : targetRatingItems.map(item => item.path),
    [membershipPaths, targetItems, targetRatingItems],
  )
  const target = useMemo<BrowseSnapshotTarget>(() => ({
    targetKey,
    resetKey,
    membershipPaths,
    ratingPaths,
    filteredCount: targetFilteredCount,
    scopeTotal: targetScopeTotal,
    windowOffset: targetWindowOffset,
    metricsPopulationItemsComplete: targetMetricsPopulationItemsComplete,
    metricsFilteredItemsComplete: targetMetricsFilteredItemsComplete,
    metricRailState: targetMetricRailState,
    metricRailHistogram: targetMetricRailHistogram,
    metricRailKey: targetMetricRailKey,
    metricRailSortDir: targetMetricRailSortDir,
    settled: targetSettled,
    statusKind,
  }), [
    resetKey,
    targetScopeTotal,
    targetWindowOffset,
    targetFilteredCount,
    membershipPaths,
    targetKey,
    targetMetricRailState,
    targetMetricRailHistogram,
    targetMetricRailKey,
    targetMetricRailSortDir,
    targetMetricsPopulationItemsComplete,
    targetMetricsFilteredItemsComplete,
    ratingPaths,
    targetSettled,
    statusKind,
  ])
  const sameQuery = previous?.resetKey === resetKey && previous.targetKey === targetKey
  const change = sameQuery ? galleryWindowChange(previous, membershipPaths, targetWindowOffset) : 'replace'
  const needsWindow = previous?.resetKey === resetKey ? change !== 'same' : prepareOnEntry
  const prepare = needsWindow && targetSettled && targetItems.length > 0
    && statusKind !== 'failed' && statusKind !== 'unsupported'
  const media = useGridMedia(targetKey, resetKey, targetItems, targetWindowOffset, prepare, waitForDetails)
  const preparingPage = media.candidate && !waitForDetails && (change === 'before' || change === 'after')
    && previous?.filteredCount === targetFilteredCount && previous.scopeTotal === targetScopeTotal ? change : null
  // An edit beyond the loaded page can change the total without changing
  // a single visible path. Its chart still belongs to the same promotion.
  const awaitingCounts = waitForDetails && previous?.resetKey === resetKey
    && (previous.filteredCount !== targetFilteredCount || previous.scopeTotal !== targetScopeTotal)
  const resolved = resolvePresentedBrowseSnapshot({
    target: media.candidate || awaitingCounts ? { ...target, settled: false } : target,
    previous,
    expiredTargetKey,
  })
  const liveItems = useLivePresentedItems(
    resolved,
    resolved.retained ? committedItemsRef.current : targetByPath,
  )
  useLayoutEffect(() => {
    setExpiredTargetKey(null)
  }, [resetKey, targetKey])

  useEffect(() => {
    if (!resolved.retained || preparingPage) return
    const timeoutId = window.setTimeout(() => {
      if (latestTargetKeyRef.current === targetKey) setExpiredTargetKey(targetKey)
    }, GRID_PRESENTATION_GRACE_MS)
    return () => window.clearTimeout(timeoutId)
  }, [resolved.retained, preparingPage, resetKey, targetKey])

  useLayoutEffect(() => {
    if (resolved.phase !== 'steady') return
    if (latestTargetKeyRef.current !== targetKey) return
    if (expiredTargetKey === targetKey) setExpiredTargetKey(null)
    committedRef.current = committedSnapshot(resolved)
    committedItemsRef.current = targetByPath
  }, [expiredTargetKey, resolved, targetByPath, targetKey])

  return {
    ...resolved,
    ...liveItems,
    // Treat the decode as part of the page read. Keep keyboard focus,
    // selection and editing on the current rows until the new ones join.
    phase: preparingPage ? 'steady' : resolved.phase,
    retained: !preparingPage && resolved.retained,
    preparingPage,
    media,
  }
}
