import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { deferred, makeItem } from '../../lib/__tests__/fixtures'
import { shareFieldData } from '../../api/fieldCache'
import type { QueryDependencyManifest } from '../../lib/types'
import { browseEntityStore } from '../model/browseEntityStore'
import {
  AnnotationReconciler,
  guardBrowseRead,
  mutationAffectsDependencyManifest,
} from '../model/appShellStateSync'

const QUERY_KEY = ['folder-query', 'active'] as const
const FACET_KEY = ['folder-facets', 'active'] as const

function manifest(fields: string[]): QueryDependencyManifest {
  return {
    fields,
    metric_keys: [],
    categorical_keys: [],
    unknown: false,
  }
}

function activeQueries(queryFields: string[], facetFields?: string[]) {
  const client = new QueryClient()
  function observe(queryKey: readonly unknown[], fields: string[]) {
    const data = { dependency_manifest: manifest(fields) }
    const observer = new QueryObserver(client, {
      queryKey, queryFn: async () => data, initialData: data, staleTime: Infinity,
    })
    onTestFinished(observer.subscribe(() => {}))
  }
  observe(QUERY_KEY, queryFields)
  if (facetFields) observe(FACET_KEY, facetFields)
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const project = vi.fn()
  return { invalidate, project, reconciler: new AnnotationReconciler(client, project) }
}

function projection(mutationId: string) {
  return {
    mutationId,
    changedFields: ['star'],
    item: { path: '/shots/a.jpg', star: 1 as const },
  }
}

describe('AnnotationReconciler', () => {
  it.each([
    ['fixed', true], ['interior', true], ['tied minimum', true], ['sole minimum', false],
    ['unprojected', false], ['unloaded', false], ['anchored', false],
  ] as const)(
    'keeps the ordered window and sparse chart on one result for a %s rating contribution',
    async (kind, immediate) => {
      const client = new QueryClient()
      const edit = projection('rated')
      const { path } = edit.item
      const base = { analysis_query_key: 'run', dependency_manifest: manifest(['star']) }
      const page = { ...base, filtered_total: 5, scope_total: 7 }
      const first = [kind === 'unloaded' ? '/other.jpg' : path, '/b.jpg']
      const offset = kind === 'anchored' ? 1 : 0
      const before = { pageParams: [0, offset + 2], pages: [
        { ...page, offset, item_paths: first },
        { ...page, offset: offset + 2, item_paths: ['/c.jpg', '/d.jpg'] },
      ] }
      const domain = { min: 0, max: 1 }
      const auto = kind === 'interior' || kind === 'tied minimum' || kind === 'sole minimum'
      const fields = {
        metric_keys: ['q', '__proto__'], categorical_keys: [],
        histogram_domains: auto ? undefined : { q: domain, ['__proto__']: domain },
      }
      const key = [...FACET_KEY, JSON.stringify(fields)]
      const counts = {
        ...base, total_items: 5, categoricals: {},
        count_provenance: { source: 'backend_query', scope_total: 7, query_filtered_total: 5 },
        metrics: {
          q: { categories: [], histogram: { ...domain, count: 1, bins: [0, 1] } },
          ['__proto__']: { categories: [], histogram: { ...domain, count: 3, bins: [2, 1] } },
        },
      }
      const after = {
        ...counts, total_items: 4,
        metrics: { ['__proto__']: { categories: [], histogram: {
          min: kind === 'sole minimum' ? 0.2 : 0, max: 1, count: 2, bins: [1, 1],
        } } },
        count_provenance: { ...counts.count_provenance, query_filtered_total: 4 },
      }
      client.setQueryData(QUERY_KEY, before)
      client.setQueryData(key, counts)
      const reloadChart = vi.fn(async () => after)
      const stopCounts = new QueryObserver(client, {
        queryKey: key, queryFn: reloadChart, staleTime: Infinity, meta: { facetFields: fields },
        structuralSharing: shareFieldData,
      }).subscribe(() => {})
      const repaired = { pageParams: [0, 2], pages: [
        { ...page, filtered_total: 4, offset: 0, item_paths: kind === 'unloaded' ? first : ['/b.jpg', '/c.jpg'] },
        { ...page, filtered_total: 4, offset: 2, item_paths: kind === 'unloaded' ? ['/c.jpg', '/d.jpg'] : ['/d.jpg', '/e.jpg'] },
      ] }
      const stopGallery = new QueryObserver(client, {
        queryKey: QUERY_KEY, queryFn: async () => repaired, staleTime: Infinity,
        meta: { ratingRemoval: {
          anchorPath: kind === 'anchored' ? '/b.jpg' : undefined,
          ratings: [{ starsNotIn: { values: [1] } }],
          projection: { metric_keys: kind === 'unprojected' ? [] : fields.metric_keys, categorical_keys: [] },
        } },
      }).subscribe(() => {})
      // Another value in the same bin only preserves the scale if it is exactly the minimum.
      browseEntityStore.ingest([
        makeItem(path, { star: null, metrics: { q: 1, ['__proto__']: kind === 'interior' ? 0.2 : 0 } }),
        makeItem('/b.jpg', { metrics: { ['__proto__']: kind === 'sole minimum' ? 0.2 : 0 } }),
      ])
      try {
        const sync = new AnnotationReconciler(client, patch => browseEntityStore.patch(patch))
        sync.accept(edit)
        if (immediate) {
          expect(client.getQueryData(QUERY_KEY)).toMatchObject({ pages: [
            { filtered_total: 4, offset: 0, item_paths: ['/b.jpg'] },
            { filtered_total: 4, offset: 1, item_paths: ['/c.jpg', '/d.jpg'] },
          ] })
          expect(client.getQueryData(key)).toEqual(after)
          expect(Object.keys(client.getQueryData<typeof counts>(key)!.metrics)).toEqual(['__proto__'])
        } else {
          expect(client.getQueryData(QUERY_KEY)).toBe(before)
          expect(client.getQueryData(key)).toBe(counts)
        }
        await sync.whenIdle()
        expect(reloadChart).toHaveBeenCalledTimes(immediate ? 0 : 1)
        expect(client.getQueryData(QUERY_KEY)).toEqual(repaired)
        expect(client.getQueryData(key)).toEqual(after)
      } finally {
        stopCounts()
        stopGallery()
        browseEntityStore.evict(path)
        browseEntityStore.evict('/b.jpg')
        client.clear()
      }
    },
  )

  it('expires inactive results and disabled rating alternatives without fetching them', async () => {
    const client = new QueryClient()
    const read = vi.fn(async () => ({ dependency_manifest: manifest(['star']) }))
    const rating = { dependency_manifest: manifest(['star']) }
    const oldChart = ['folder-facets', 'last-field']
    const unrelated = ['folder-facets', 'population']
    client.setQueryData(QUERY_KEY, { pages: [rating] })
    client.setQueryData(oldChart, rating)
    client.setQueryData(unrelated, { dependency_manifest: manifest([]) })
    const dialog = new QueryObserver(client, {
      queryKey: FACET_KEY, queryFn: read, initialData: rating, enabled: false, staleTime: 10_000,
    })
    const stop = dialog.subscribe(() => undefined)
    const reconciler = new AnnotationReconciler(client, vi.fn())
    reconciler.accept(projection('remote-star'))
    await reconciler.whenIdle()

    for (const key of [QUERY_KEY, oldChart, FACET_KEY]) expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false)
    expect(reconciler.diagnostics().reconciliationPasses).toBe(0)
    expect(read).not.toHaveBeenCalled()
    dialog.setOptions({ queryKey: FACET_KEY, queryFn: read, enabled: true, staleTime: 10_000 })
    expect(read).toHaveBeenCalledTimes(1)
    stop()
    client.clear()
  })

  it.each([1, 2])('leaves page %i running when its order and filters ignore ratings', async (page) => {
    const client = new QueryClient()
    const read = vi.fn(async () => ({ dependency_manifest: manifest([]) }))
    const observer = new QueryObserver(client, {
      queryKey: QUERY_KEY,
      queryFn: read,
      initialData: page === 2 ? { dependency_manifest: manifest([]) } : undefined,
      meta: { dependsOnRatings: false },
    })
    const stop = observer.subscribe(() => undefined)
    const reconciler = new AnnotationReconciler(client, vi.fn())
    reconciler.accept(projection('peer-rating'))
    await reconciler.whenIdle()
    stop()

    expect(read).toHaveBeenCalledTimes(1)
    expect(reconciler.diagnostics().reconciliationPasses).toBe(0)
  })

  it.each(['folder-query', 'folder-facets'])('supersedes a first %s read that predates a peer rating', async (key) => {
    const client = new QueryClient()
    const first = deferred<void>()
    let matches = 1
    const observer = new QueryObserver(client, {
      queryKey: [key, 'five-stars'],
      queryFn: (context) => {
        const count = matches
        const data = { count, dependency_manifest: manifest(['star']) }
        return guardBrowseRead(context, count === 1 ? first.promise.then(() => data) : Promise.resolve(data))
      },
      staleTime: Infinity,
    })
    const presented: number[] = []
    const stop = observer.subscribe(({ data }) => {
      if (data) presented.push(data.count)
    })

    const reconciler = new AnnotationReconciler(client, vi.fn())
    matches = 2
    reconciler.accept(projection('peer-rating'))
    first.resolve()
    await reconciler.whenIdle()
    stop()

    expect(presented).toEqual([2])
  })

  it('refreshes a stale count without projecting an older edit over the new row', async () => {
    const { project, reconciler } = activeQueries([], ['star'])
    const late = { mutationId: 'old', changedFields: ['star'] }
    expect(reconciler.accept(late)).toBe(true)
    expect(reconciler.accept(late)).toBe(false)
    await reconciler.whenIdle()
    expect(project).not.toHaveBeenCalled()
    expect(reconciler.diagnostics().reconciliationPasses).toBe(1)
  })

  it('projects an irrelevant star change without query or facet requests', async () => {
    const { invalidate, project, reconciler } = activeQueries(['added_at'], [])
    expect(reconciler.accept(projection('patch-1'))).toBe(true)
    await reconciler.whenIdle()

    expect(project).toHaveBeenCalledTimes(1)
    expect(invalidate).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure'])('ignores superseded %s during a rapid rating burst', async (outcome) => {
    const client = new QueryClient()
    const data = (lead: string) => ({ lead, dependency_manifest: manifest(['star']) })
    const first = deferred<void>()
    let reads = 0
    const read = async () => {
      if (++reads > 1) return data('c')
      await first.promise
      if (outcome === 'failure') throw new Error('obsolete failure')
      return data('b')
    }
    const observer = new QueryObserver(client, {
      queryKey: QUERY_KEY,
      initialData: data('a'),
      queryFn: (context) => guardBrowseRead(context, read()),
      retry: false,
      staleTime: Infinity,
    })
    const presented = new Set<string>()
    const stop = observer.subscribe(({ data, isError }) => {
      if (isError) presented.add('error')
      if (data) presented.add(data.lead)
    })
    const reconciler = new AnnotationReconciler(client, vi.fn())

    reconciler.accept(projection('five-stars'))
    reconciler.accept(projection('one-star'))
    reconciler.accept(projection('four-stars'))
    first.resolve()
    await reconciler.whenIdle()
    stop()

    expect(reads).toBe(2)
    expect([...presented]).toEqual(['a', 'c'])
  })

  it.each([2, 12])('waits for quiet after an obsolete read but bounds a burst of %i updates', async count => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    const client = new QueryClient()
    const data = { dependency_manifest: manifest(['star']) }
    const project = vi.fn()
    const reads = vi.fn(async () => data)
    const observer = new QueryObserver(client, {
      queryKey: QUERY_KEY,
      initialData: data,
      queryFn: context => guardBrowseRead(context, reads()),
      staleTime: Infinity,
    })
    const stop = observer.subscribe(() => undefined)
    try {
      const sync = new AnnotationReconciler(client, project)
      sync.accept(projection('start'))
      expect(reads).toHaveBeenCalledTimes(1)
      sync.accept(projection('superseded'))
      for (let i = 0; i < count; i++) {
        await vi.advanceTimersByTimeAsync(40)
        sync.accept(projection(String(i)))
      }
      expect(project).toHaveBeenCalledTimes(count + 2)
      expect(reads).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(count === 12 ? 20 : 50)
      await sync.whenIdle()
      expect(reads).toHaveBeenCalledTimes(2)
    } finally {
      stop()
      client.clear()
      vi.useRealTimers()
    }
  })

  it.each(['response-first', 'event-first'])('coalesces %s delivery into one logical mutation', async order => {
    const { invalidate, project, reconciler } = activeQueries(['star'])
    invalidate.mockResolvedValue()
    const response = projection('patch-1')
    const event = { ...response, item: { ...response.item, metrics: { quality: 0.5 } }, replaceMutableMetrics: true }
    const [first, duplicate] = order === 'response-first' ? [response, event] : [event, response]

    expect(reconciler.accept(first)).toBe(true)
    expect(reconciler.accept(structuredClone(first))).toBe(false)
    expect(reconciler.accept(duplicate)).toBe(false)
    await reconciler.whenIdle()

    expect(project).toHaveBeenCalledTimes(1)
    expect(project.mock.calls[0][0]).toEqual(first.item)
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it('allows only one dirty trailing pass for a rapid relevant burst', async () => {
    const { invalidate, reconciler } = activeQueries(['star'], ['star'])
    const resolvers: Array<() => void> = []
    invalidate.mockImplementation(() => new Promise<void>(resolve => resolvers.push(resolve)))
    for (let i = 0; i < 20; i++) reconciler.accept(projection('patch-' + i))
    expect(invalidate).toHaveBeenCalledTimes(2)

    resolvers.splice(0).forEach((resolve) => resolve())
    await vi.waitFor(() => {
      expect(invalidate).toHaveBeenCalledTimes(4)
    })
    resolvers.splice(0).forEach((resolve) => resolve())
    await reconciler.whenIdle()

    expect(reconciler.diagnostics().reconciliationPasses).toBe(2)
  })

  it('bounds seen mutation IDs by count and TTL', () => {
    const queryClient = new QueryClient()
    let now = 0
    const reconciler = new AnnotationReconciler(queryClient, vi.fn(), () => now)

    for (let index = 0; index < 600; index += 1) {
      reconciler.accept(projection(`patch-${index}`))
    }
    expect(reconciler.diagnostics().seenMutationIds).toBe(512)

    now = 10 * 60_000 + 1
    reconciler.accept(projection('patch-fresh'))
    expect(reconciler.diagnostics().seenMutationIds).toBe(1)
  })

  it('forces one active query and facet repair after a persistence epoch change', async () => {
    const { invalidate, reconciler } = activeQueries([], [])
    invalidate.mockResolvedValue()
    await reconciler.reconcileAll()

    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(reconciler.diagnostics().reconciliationPasses).toBe(1)
  })

  it('propagates forced repair refetch failures to the persistence retry owner', async () => {
    const { invalidate, reconciler } = activeQueries([])
    invalidate.mockRejectedValue(new Error('offline'))
    await expect(reconciler.reconcileAll()).rejects.toThrow('offline')
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: QUERY_KEY }),
      { throwOnError: true },
    )
  })
})

describe('mutationAffectsDependencyManifest', () => {
  it('intersects field, metric, and categorical mutations and falls back for unknown manifests', () => {
    const dependencies: QueryDependencyManifest = {
      fields: ['notes'],
      metric_keys: ['quality'],
      categorical_keys: ['source'],
      unknown: false,
    }

    expect(mutationAffectsDependencyManifest(['star'], dependencies)).toBe(false)
    expect(mutationAffectsDependencyManifest(['notes'], dependencies)).toBe(true)
    expect(mutationAffectsDependencyManifest(['metric:quality'], dependencies)).toBe(true)
    expect(mutationAffectsDependencyManifest(['categorical:source'], dependencies)).toBe(true)
    expect(mutationAffectsDependencyManifest(['star'], { ...dependencies, unknown: true })).toBe(true)
    expect(mutationAffectsDependencyManifest(['star'], null)).toBe(true)
  })
})
