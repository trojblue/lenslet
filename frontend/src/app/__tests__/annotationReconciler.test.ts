import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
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

function activateQuery(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  dependencyManifest: QueryDependencyManifest,
): () => void {
  const data = { dependency_manifest: dependencyManifest }
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn: async () => data,
    initialData: data,
    staleTime: Infinity,
  })
  return observer.subscribe(() => undefined)
}

function projection(mutationId: string) {
  return {
    mutationId,
    changedFields: ['star'],
    item: { path: '/shots/a.jpg', star: 1 as const },
  }
}

describe('AnnotationReconciler', () => {
  it.each(['known', 'unprojected', 'unloaded', 'anchored'])(
    'keeps the ordered window and sparse chart on one result for a %s rating contribution',
    async (kind) => {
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
      const fields = {
        metric_keys: ['q', '__proto__'], categorical_keys: [],
        histogram_domains: { q: domain, ['__proto__']: domain },
      }
      const key = [...FACET_KEY, JSON.stringify(fields)]
      const counts = {
        ...base, total_items: 5, categoricals: {},
        count_provenance: { source: 'backend_query', scope_total: 7, query_filtered_total: 5 },
        metrics: {
          q: { categories: [], histogram: { ...domain, count: 1, bins: [0, 1] } },
          ['__proto__']: { categories: [], histogram: { ...domain, count: 2, bins: [1, 1] } },
        },
      }
      const after = {
        ...counts, total_items: 4,
        metrics: { ['__proto__']: { categories: [], histogram: { ...domain, count: 1, bins: [0, 1] } } },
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
      browseEntityStore.ingest([{
        path, name: 'a.jpg', mime: 'image/jpeg', width: 8, height: 8, size: 1,
        has_thumbnail: true, has_metadata: false, star: null, metrics: { q: 1, ['__proto__']: 0 },
      }])
      try {
        const sync = new AnnotationReconciler(client, patch => browseEntityStore.patch(patch))
        sync.accept(edit)
        if (kind === 'known') {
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
        expect(reloadChart).toHaveBeenCalledTimes(kind === 'known' ? 0 : 1)
        expect(client.getQueryData(QUERY_KEY)).toEqual(repaired)
        expect(client.getQueryData(key)).toEqual(after)
      } finally {
        stopCounts()
        stopGallery()
        browseEntityStore.evict(path)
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
    let release!: () => void
    const first = new Promise<void>((resolve) => { release = resolve })
    let matches = 1
    const observer = new QueryObserver(client, {
      queryKey: [key, 'five-stars'],
      queryFn: (context) => {
        const count = matches
        const data = { count, dependency_manifest: manifest(['star']) }
        return guardBrowseRead(context, count === 1 ? first.then(() => data) : Promise.resolve(data))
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
    release()
    await reconciler.whenIdle()
    stop()

    expect(presented).toEqual([2])
  })

  it('projects an irrelevant star change without query or facet requests', async () => {
    const queryClient = new QueryClient()
    const stopQuery = activateQuery(queryClient, QUERY_KEY, manifest(['added_at']))
    const stopFacets = activateQuery(queryClient, FACET_KEY, manifest([]))
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const project = vi.fn()
    const reconciler = new AnnotationReconciler(queryClient, project)

    expect(reconciler.accept(projection('patch-1'))).toBe(true)
    await reconciler.whenIdle()

    expect(project).toHaveBeenCalledTimes(1)
    expect(invalidate).not.toHaveBeenCalled()
    stopQuery()
    stopFacets()
  })

  it.each(['success', 'failure'])('ignores superseded %s during a rapid rating burst', async (outcome) => {
    const client = new QueryClient()
    const data = (lead: string) => ({ lead, dependency_manifest: manifest(['star']) })
    let release!: () => void
    const first = new Promise<void>((resolve) => { release = resolve })
    let reads = 0
    const read = async () => {
      if (++reads > 1) return data('c')
      await first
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
    release()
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

  it.each([
    ['response-first', ['patch-1', 'patch-1']],
    ['event-first', ['patch-1', 'patch-1']],
  ])('coalesces %s delivery into one logical mutation', async (_label, mutationIds) => {
    const queryClient = new QueryClient()
    const stopQuery = activateQuery(queryClient, QUERY_KEY, manifest(['star']))
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue()
    const project = vi.fn()
    const reconciler = new AnnotationReconciler(queryClient, project)

    expect(reconciler.accept(projection(mutationIds[0]))).toBe(true)
    expect(reconciler.accept(projection(mutationIds[1]))).toBe(false)
    await reconciler.whenIdle()

    expect(project).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledTimes(1)
    stopQuery()
  })

  it('allows only one dirty trailing pass for a rapid relevant burst', async () => {
    const queryClient = new QueryClient()
    const stopQuery = activateQuery(queryClient, QUERY_KEY, manifest(['star']))
    const stopFacets = activateQuery(queryClient, FACET_KEY, manifest(['star']))
    const resolvers: Array<() => void> = []
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(() => (
      new Promise<void>((resolve) => resolvers.push(resolve))
    ))
    const reconciler = new AnnotationReconciler(queryClient, vi.fn())

    reconciler.accept(projection('patch-0'))
    for (let index = 1; index < 20; index += 1) {
      reconciler.accept(projection(`patch-${index}`))
    }
    expect(invalidate).toHaveBeenCalledTimes(2)

    resolvers.splice(0).forEach((resolve) => resolve())
    await vi.waitFor(() => {
      expect(invalidate).toHaveBeenCalledTimes(4)
    })
    resolvers.splice(0).forEach((resolve) => resolve())
    await reconciler.whenIdle()

    expect(reconciler.diagnostics().reconciliationPasses).toBe(2)
    stopQuery()
    stopFacets()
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
    const queryClient = new QueryClient()
    const stopQuery = activateQuery(queryClient, QUERY_KEY, manifest([]))
    const stopFacets = activateQuery(queryClient, FACET_KEY, manifest([]))
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue()
    const reconciler = new AnnotationReconciler(queryClient, vi.fn())

    await reconciler.reconcileAll()

    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(reconciler.diagnostics().reconciliationPasses).toBe(1)
    stopQuery()
    stopFacets()
  })

  it('propagates forced repair refetch failures to the persistence retry owner', async () => {
    const queryClient = new QueryClient()
    const stopQuery = activateQuery(queryClient, QUERY_KEY, manifest([]))
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockRejectedValue(
      new Error('offline'),
    )
    const reconciler = new AnnotationReconciler(queryClient, vi.fn())

    await expect(reconciler.reconcileAll()).rejects.toThrow('offline')
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: QUERY_KEY }),
      { throwOnError: true },
    )
    stopQuery()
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
