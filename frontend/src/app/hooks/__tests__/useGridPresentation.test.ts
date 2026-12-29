import { describe, expect, it } from 'vitest'
import { makeItem } from '../../../lib/__tests__/fixtures'
import {
  GRID_PRESENTATION_GRACE_MS,
  galleryWindowChange,
  overlayLiveBrowseEntity,
  resolvePresentedBrowseSnapshot,
  type BrowseSnapshotTarget,
  type CommittedBrowseSnapshot,
} from '../useGridPresentation'

function target(
  targetKey: string,
  overrides: Partial<BrowseSnapshotTarget> = {},
): BrowseSnapshotTarget {
  return {
    targetKey,
    resetKey: 'workspace-a:source',
    membershipPaths: [`/${targetKey}.jpg`],
    ratingPaths: [`/${targetKey}.jpg`],
    filteredCount: 1,
    scopeTotal: 10,
    windowOffset: 0,
    metricsPopulationItemsComplete: true,
    metricsFilteredItemsComplete: true,
    metricRailState: 'ready',
    metricRailHistogram: { bins: [1, 2], min: 0, max: 1, count: 3 },
    metricRailKey: 'score',
    metricRailSortDir: 'desc',
    settled: true,
    statusKind: 'ready',
    ...overrides,
  }
}

function present(
  target: BrowseSnapshotTarget,
  previous: CommittedBrowseSnapshot | null = null,
  expiredTargetKey: string | null = null,
) {
  return resolvePresentedBrowseSnapshot({ target, previous, expiredTargetKey })
}

function commit(next: BrowseSnapshotTarget, previous: CommittedBrowseSnapshot | null = null) {
  const {
    requestedTargetKey: _requestedTargetKey,
    phase: _phase,
    retained: _retained,
    ...snapshot
  } = present(next, previous)
  return snapshot
}

describe('presented browse snapshot continuity', () => {
  const settledA = commit(target('a'))
  const loading = { settled: false, statusKind: 'loading' } as const
  const noMatches = { membershipPaths: [], ratingPaths: [], filteredCount: 0 }

  it('reuses an unchanged window but prepares even one new neighbor before a page extension', () => {
    const before = { windowOffset: 1000, membershipPaths: ['a', 'b', 'c'] }
    expect(galleryWindowChange(before, ['a', 'b', 'c'], 1000)).toBe('same')
    expect(galleryWindowChange(before, ['a', 'b', 'c', 'd'], 1000)).toBe('after')
    expect(galleryWindowChange(before, ['z', 'a', 'b', 'c'], 999)).toBe('before')
    expect(galleryWindowChange(before, ['a', 'b', 'c'], 999)).toBe('replace')
    expect(galleryWindowChange(before, ['a', 'c', 'b'], 1000)).toBe('replace')
    expect(galleryWindowChange(before, ['b', 'c'], 1001)).toBe('replace')
  })

  it('keeps a distant image range with its rows until the start of the gallery settles', () => {
    const linked = commit(target('link', { filteredCount: 40000, scopeTotal: 40000, windowOffset: 28500 }))
    const pending = present(target('start', loading), linked)
    expect(pending).toMatchObject({ windowOffset: 28500, membershipPaths: ['/link.jpg'], retained: true })
    expect(commit(target('start'), linked)).toMatchObject({ windowOffset: 0, membershipPaths: ['/start.jpg'] })
  })

  it('keeps the folder total when a search matches more than the loaded page', () => {
    const partial = { scopeTotal: 1701, metricsPopulationItemsComplete: false, metricsFilteredItemsComplete: false }
    const folder = commit(target('folder', { ...partial, filteredCount: 1701 }))
    const search = commit(target('search', { ...partial, filteredCount: 1100 }), folder)
    expect(folder).toMatchObject({ filteredCount: 1701, scopeTotal: 1701 })
    expect(search).toMatchObject({ filteredCount: 1100, scopeTotal: 1701 })
  })

  it.each([
    {
      phase: 'grace',
      expired: null,
      next: target('b', {
        ...loading, ...noMatches, scopeTotal: 0, metricsFilteredItemsComplete: false, metricRailState: 'pending',
      }),
    },
    { phase: 'loading', expired: 'b', next: target('b', loading) },
  ])('retains the complete prior snapshot during $phase', ({ phase, expired, next }) => {
    expect(GRID_PRESENTATION_GRACE_MS).toBe(800)
    const result = present(next, settledA, expired)
    expect(result).toMatchObject({
      targetKey: 'a',
      requestedTargetKey: 'b',
      membershipPaths: ['/a.jpg'],
      ratingPaths: ['/a.jpg'],
      filteredCount: 1,
      scopeTotal: 10,
      metricsPopulationItemsComplete: true,
      metricsFilteredItemsComplete: true,
      metricRailState: 'ready',
      metricRailHistogram: { bins: [1, 2], min: 0, max: 1, count: 3 },
      phase,
      retained: true,
    })
  })

  it('keeps browse membership pending until the independent metric rail is ready', () => {
    const pendingRail = present(target('b', {
      settled: false,
      statusKind: 'ready',
      metricRailState: 'pending',
      metricRailHistogram: null,
    }), settledA)
    const readyRail = commit(target('b', {
      metricRailState: 'ready',
      metricRailHistogram: { bins: [3, 1], min: 10, max: 20, count: 4 },
    }), settledA)

    expect(pendingRail).toMatchObject({
      targetKey: 'a',
      requestedTargetKey: 'b',
      metricRailHistogram: { bins: [1, 2], min: 0, max: 1, count: 3 },
      retained: true,
    })
    expect(readyRail).toMatchObject({
      targetKey: 'b',
      metricRailHistogram: { bins: [3, 1], min: 10, max: 20, count: 4 },
    })
  })

  it('increments epochs only when a target or reset boundary commits', () => {
    const refreshedA = commit(target('a', { filteredCount: 2 }), settledA)
    const settledB = commit(target('b'), refreshedA)
    const resetB = commit(target('b', { resetKey: 'workspace-b:source' }), settledB)

    expect(settledA.epoch).toBe(1)
    expect(refreshedA.epoch).toBe(1)
    expect(settledB.epoch).toBe(2)
    expect(resetB.epoch).toBe(3)
  })

  it('commits terminal empty and error targets atomically', () => {
    const empty = commit(target('empty', {
      ...noMatches,
      scopeTotal: 10,
      metricRailState: 'empty',
      statusKind: 'empty',
    }), settledA)
    const failed = commit(target('failed', {
      ...noMatches,
      scopeTotal: 0,
      metricsFilteredItemsComplete: false,
      metricsPopulationItemsComplete: false,
      metricRailState: 'pending',
      settled: false,
      statusKind: 'failed',
    }), empty)

    expect(empty).toMatchObject({
      targetKey: 'empty',
      membershipPaths: [],
      filteredCount: 0,
      metricsFilteredItemsComplete: true,
    })
    expect(failed).toMatchObject({
      targetKey: 'failed',
      membershipPaths: [],
      filteredCount: null,
      scopeTotal: null,
      metricsFilteredItemsComplete: false,
      metricRailState: 'error',
      metricRailHistogram: null,
      metricRailKey: null,
    })
  })

  it.each([null, 'b'])('invalidates retention immediately and delays cold loading copy (%s)', expiredTargetKey => {
    const result = present(target('b', { ...loading, resetKey: 'workspace-b:source' }), settledA, expiredTargetKey)
    expect(result).toMatchObject({
      targetKey: null,
      membershipPaths: [],
      phase: expiredTargetKey ? 'loading' : 'grace',
      retained: false,
    })
  })

  it.each(['empty', 'failed', 'unsupported'] as const)(
    'retains a settled %s result through grace and slow recovery',
    statusKind => {
      const previous = commit(target('a', {
        ...noMatches, settled: statusKind === 'empty', statusKind,
      }))
      const next = target('b', loading)
      for (const expiredTargetKey of [null, 'b']) {
        expect(present(next, previous, expiredTargetKey)).toMatchObject({
          ...previous, requestedTargetKey: 'b', phase: expiredTargetKey ? 'loading' : 'grace', retained: true,
        })
      }
      expect(present({ ...next, resetKey: 'other' }, previous))
        .toMatchObject({ targetKey: null, filteredCount: null, retained: false })
    },
  )

  it('treats unresolved updating data as pending instead of committing cached reset data', () => {
    const result = present(target('a', {
      resetKey: 'workspace-a:source-alt', settled: false, statusKind: 'updating',
    }), settledA)

    expect(result).toMatchObject({
      targetKey: null,
      requestedTargetKey: 'a',
      membershipPaths: [],
      phase: 'grace',
      retained: false,
    })
  })

  it('keeps A through A-to-B-to-C and ignores B expiry for the latest C target', () => {
    const pendingB = present(target('b', loading), settledA)
    const pendingC = present(target('c', loading), settledA, 'b')
    const settledC = commit(target('c'), settledA)

    expect(pendingB).toMatchObject({ targetKey: 'a', requestedTargetKey: 'b', phase: 'grace' })
    expect(pendingC).toMatchObject({ targetKey: 'a', requestedTargetKey: 'c', phase: 'grace' })
    expect(settledC).toMatchObject({ targetKey: 'c', membershipPaths: ['/c.jpg'], epoch: 2 })
  })

  it('keeps committed similarity payloads while overlaying live annotations', () => {
    const base = makeItem('/similar.jpg', { name: '/similar.jpg', width: 8, height: 6, has_metadata: false })
    const committed = {
      ...base,
      star: 1 as const,
      metrics: { derived_score: 0.8, reviewer_score: 1 },
      mutable_metric_keys: ['reviewer_score'],
    }
    const live = {
      ...base,
      name: 'target-b-name',
      star: 5 as const,
      notes: 'updated during grace',
      metrics: { target_b_score: 99, reviewer_score: 4 },
      mutable_metric_keys: ['reviewer_score'],
    }

    expect(overlayLiveBrowseEntity(committed, undefined)).toBe(committed)
    expect(overlayLiveBrowseEntity(committed, live)).toMatchObject({
      star: 5,
      notes: 'updated during grace',
      metrics: { derived_score: 0.8, reviewer_score: 4 },
    })
    expect(overlayLiveBrowseEntity(committed, live)?.name).toBe('/similar.jpg')
  })
})
