import { describe, expect, it, vi } from 'vitest'
import { makeItem } from '../../../lib/__tests__/fixtures'
import type { BrowseItemPayload } from '../../../lib/types'
import { BrowseEntityStore } from '../browseEntityStore'

function item(path: string, star: BrowseItemPayload['star'] = null) {
  return makeItem(path, { name: path, width: 8, height: 6, star })
}

describe('BrowseEntityStore', () => {
  it('knows which server supplied the revision after sorting and reopening', () => {
    const store = new BrowseEntityStore()
    const path = '/a.jpg'
    const read = (bootEpoch: string, version: number) => {
      store.ingest([makeItem(path, { version })], { ...store.beginRequest(), bootEpoch })
    }
    read('first', 3)
    expect(store.versionAt(path, 'first')).toBe(3)
    expect(store.versionAt(path, 'reopened')).toBeUndefined()
    read('reopened', 1)
    expect(store.versionAt(path, 'reopened')).toBe(1)
    expect(store.versionAt(path, 'first')).toBeUndefined()
  })

  it('patches one immutable entity and notifies only its path', () => {
    const store = new BrowseEntityStore()
    store.ingest([item('/a.jpg'), item('/b.jpg')])
    const beforeA = store.get('/a.jpg')
    const beforeB = store.get('/b.jpg')
    const onA = vi.fn()
    const onB = vi.fn()
    store.subscribe(['/a.jpg'], onA)
    store.subscribe(['/b.jpg'], onB)

    expect(store.patch({ path: '/a.jpg', star: 4 })).toBe(true)

    expect(store.get('/a.jpg')).not.toBe(beforeA)
    expect(store.get('/a.jpg')?.star).toBe(4)
    expect(store.get('/b.jpg')).toBe(beforeB)
    expect(onA).toHaveBeenCalledTimes(1)
    expect(onB).not.toHaveBeenCalled()
  })

  it('extends both edges and releases displaced rows without evicting overlapping or selected ones', () => {
    const store = new BrowseEntityStore(() => 0, 0, 0)
    const notify = vi.fn()
    const gallery = store.observe(notify)
    const selection = store.subscribe(['/b.jpg'])
    gallery.replace(['/a.jpg', '/b.jpg', '/c.jpg'])
    store.ingest([item('/a.jpg', 3), item('/b.jpg'), item('/c.jpg')])
    expect(gallery.replace(['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg'])).toEqual(['/d.jpg'])
    const paths = ['/z.jpg', '/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg']
    expect(gallery.replace(paths)).toEqual(['/z.jpg'])
    expect(gallery.replace([...paths])).toEqual([])
    store.ingest([item('/z.jpg'), item('/d.jpg')])
    expect(store.size()).toBe(5)

    const refreshed = ['/z.jpg', '/a.jpg', '/e.jpg', '/d.jpg', '/f.jpg']
    expect(gallery.replace(refreshed)).toBe(refreshed)
    expect(store.get('/a.jpg')?.star).toBe(3)
    expect(store.get('/c.jpg')).toBeUndefined()
    notify.mockClear()
    store.patch({ path: '/b.jpg', star: 5 })
    store.patch({ path: '/d.jpg', star: 2 })
    expect(notify).toHaveBeenCalledExactlyOnceWith(['/d.jpg'])
    gallery.replace([])
    expect(store.size()).toBe(1)
    store.unsubscribe([selection])
    expect(store.size()).toBe(0)

    gallery.replace(paths)
    store.ingest([item('/d.jpg')])
    expect(store.size()).toBe(1)
    gallery.release()
    gallery.release()
    expect(store.size()).toBe(0)
  })

  it('ingests duplicate paths deterministically with last value winning', () => {
    const store = new BrowseEntityStore()

    expect(store.ingest([item('/b.jpg'), item('/a.jpg', 1), item('/a.jpg', 3)])).toEqual([
      '/a.jpg',
      '/b.jpg',
    ])
    expect(store.get('/a.jpg')?.star).toBe(3)
  })

  it('keeps peer ratings received while a page of unseen photos was loading', async () => {
    const store = new BrowseEntityStore()
    const older = { ...item('/older.jpg'), version: 1 }
    const newer = { ...item('/newer.jpg', 3), version: 4 }
    const page = { items: [older, newer] }
    const pending = store.withLiveEdits(Promise.resolve(page))
    store.patch({ path: older.path, star: 1, version: 2 })
    store.patch({ path: older.path, star: 5, version: 3 })
    store.patch({ path: newer.path, star: 2, version: 3 })

    expect(store.size()).toBe(0)
    const { items } = await pending
    expect(items[0]).toMatchObject({ star: 5, version: 3 })
    expect(items[1]).toBe(newer)
    expect(await store.withLiveEdits(Promise.resolve(page))).toBe(page)
  })

  it('presents each rating batch once, in full, to overlapping gallery and selection windows', async () => {
    const store = new BrowseEntityStore()
    const [a, b, c] = ['/a', '/b', '/c']
    const gallery = vi.fn((paths: string[]) => paths.map(path => store.get(path)?.star))
    const inspector = vi.fn()
    const gridView = store.subscribe([a, b, c], gallery)
    const inspectorView = store.subscribe([b, c], inspector)
    store.ingest([item(a, 2), item(b, 2), item(c)])
    expect(gallery).toHaveBeenCalledExactlyOnceWith([a, b, c])
    gallery.mockClear()
    inspector.mockClear()

    const previous = store.beginRequest()
    for (const path of [a, b]) store.setPendingRating(path, 2)
    await Promise.resolve()
    expect(gallery).not.toHaveBeenCalled()
    for (const path of [a, b, '/missing']) store.setPendingRating(path, 5)
    await Promise.resolve()
    expect(gallery).toHaveBeenCalledExactlyOnceWith([a, b])
    expect(gallery).toHaveReturnedWith([5, 5])
    expect(inspector).toHaveBeenCalledExactlyOnceWith([b])
    store.ingest([item(a, 2), item(b, 2), item(c, 1)], previous)
    expect(gallery).toHaveLastReturnedWith([5, 5, 1])

    store.unsubscribe([gridView])
    expect(store.evict(a)).toBe(true)
    expect(store.evict(b)).toBe(false)
    store.unsubscribe([inspectorView])
    expect(store.evict(b)).toBe(true)
  })

  it('keeps the latest rating over stale saves and reveals the newest server revision on discard', async () => {
    const store = new BrowseEntityStore()
    const path = '/unvisited.jpg'
    store.setPendingRating(path, 5)
    store.ingest([item(path, 2)])
    const presented = store.get(path)
    expect(presented?.star).toBe(5)
    expect(store.get(path)).toBe(presented)
    store.setPendingRating(path, null)
    store.patch({ path, star: 5, version: 4 })
    expect(store.get(path)).toMatchObject({ star: null, version: 4 })
    store.patch({ path, star: 1, version: 5 })
    await Promise.resolve()
    const view = vi.fn()
    store.subscribe([path], view)
    store.setPendingRating(path, undefined)
    await Promise.resolve()
    expect(store.get(path)).toMatchObject({ star: 1, version: 5 })
    expect(view).toHaveBeenCalledExactlyOnceWith([path])
  })

  it('seeds missing presentation payloads without replacing live entities', () => {
    const store = new BrowseEntityStore()
    const onA = vi.fn()
    store.ingest([item('/a.jpg', 4)])
    store.subscribe(['/a.jpg'], onA)

    expect(store.seed([item('/a.jpg', 1), item('/b.jpg', 2)])).toEqual(['/b.jpg'])
    expect(store.get('/a.jpg')?.star).toBe(4)
    expect(store.get('/b.jpg')?.star).toBe(2)
    expect(onA).not.toHaveBeenCalled()
  })

  it('retains fields from cached projection variants while replacing requested keys', () => {
    const store = new BrowseEntityStore()
    const metricA = store.beginRequest({ metric_keys: ['metric_a'], categorical_keys: ['group_a'] })
    store.ingest([{
      ...item('/a.jpg'),
      metrics: { metric_a: 1 },
      categoricals: { group_a: 'one' },
    }], metricA)
    const metricB = store.beginRequest({ metric_keys: ['metric_b'], categorical_keys: ['group_b'] })
    store.ingest([{
      ...item('/a.jpg'),
      metrics: { metric_b: 2 },
      categoricals: { group_b: 'two' },
    }], metricB)

    expect(store.get('/a.jpg')?.metrics).toEqual({ metric_a: 1, metric_b: 2 })
    expect(store.get('/a.jpg')?.categoricals).toEqual({ group_a: 'one', group_b: 'two' })

    const refreshedA = store.beginRequest({ metric_keys: ['metric_a'], categorical_keys: ['group_a'] })
    store.ingest([{
      ...item('/a.jpg'),
      metrics: { metric_a: 3 },
      categoricals: {},
    }], refreshedA)
    expect(store.get('/a.jpg')?.metrics).toEqual({ metric_a: 3, metric_b: 2 })
    expect(store.get('/a.jpg')?.categoricals).toEqual({ group_b: 'two' })
  })

  it('fills missing fields after a narrower refresh without restoring superseded values', () => {
    const store = new BrowseEntityStore()
    const path = '/a.jpg'
    const search = store.beginRequest('complete')
    const refresh = store.beginRequest({ metric_keys: ['rating', 'removed'], categorical_keys: ['group'] })
    store.ingest([{ ...item(path, 4), notes: 'Now', metrics: { rating: 5 } }], refresh)
    const older = {
      ...item(path, 2), notes: 'Before',
      metrics: { rating: 1, removed: 7, sharpness: 82 },
      categoricals: { group: 'old', lighting: 'soft' },
    }
    store.ingest([older], search)
    expect(store.get(path)).toMatchObject({ star: 4, notes: 'Now' })
    expect(store.get(path)?.metrics).toEqual({ rating: 5, sharpness: 82 })
    expect(store.get(path)?.categoricals).toEqual({ lighting: 'soft' })

    store.ingest([item(path, 3)], store.beginRequest('complete'))
    expect(store.ingest([older], search)).toEqual([])
    expect(store.get(path)?.star).toBe(3)
  })

  it('rejects stale request ingestion and preserves patches accepted after request start', () => {
    const store = new BrowseEntityStore()
    store.ingest([item('/a.jpg')])
    const stale = store.beginRequest()
    const fresh = store.beginRequest()
    store.ingest([{ ...item('/a.jpg'), name: 'fresh' }], fresh)
    store.ingest([{ ...item('/a.jpg'), name: 'stale' }], stale)
    expect(store.get('/a.jpg')?.name).toBe('fresh')

    const beforeMutation = store.beginRequest()
    store.patch({ path: '/a.jpg', version: 3, star: 5, tags: ['travel'] })
    store.ingest([{ ...item('/a.jpg'), name: 'new core', version: 2, star: null, tags: ['old'] }], beforeMutation)
    expect(store.get('/a.jpg')?.name).toBe('new core')
    expect(store.get('/a.jpg')?.version).toBe(3)
    expect(store.get('/a.jpg')?.star).toBe(5)
    expect(store.get('/a.jpg')?.tags).toEqual(['travel'])
    expect(store.patch({ path: '/a.jpg', tags: ['travel'] })).toBe(false)
    expect(store.patch({ path: '/a.jpg', tags: [] })).toBe(true)
  })

  it('retains literal table column names when the metric panel requests another projection', () => {
    const store = new BrowseEntityStore()
    store.ingest([item('/a.jpg')])
    const request = store.beginRequest({ metric_keys: ['__proto__'], categorical_keys: ['constructor'] })
    store.ingest([{
      ...item('/a.jpg'),
      metrics: { ['__proto__']: 0.25 },
      categoricals: { constructor: 'A' },
    }], request)
    const row = store.get('/a.jpg')
    expect(Object.entries(row?.metrics ?? {})).toEqual([['__proto__', 0.25]])
    expect(Object.entries(row?.categoricals ?? {})).toEqual([['constructor', 'A']])
    store.patch({ path: '/a.jpg', metrics: { ['__proto__']: 0 } })
    expect(Object.entries(store.get('/a.jpg')?.metrics ?? {})).toEqual([['__proto__', 0]])
  })

  it('replaces only sidecar-owned metric keys and preserves projected static metrics', () => {
    const store = new BrowseEntityStore()
    store.ingest([{
      ...item('/a.jpg'),
      metrics: { static_score: 0.8, annotation_score: 2 },
      mutable_metric_keys: ['annotation_score'],
    }])

    store.patch(
      { path: '/a.jpg', metrics: { reviewer_score: 4 } },
      { replaceMutableMetrics: true },
    )

    expect(store.get('/a.jpg')?.metrics).toEqual({ static_score: 0.8, reviewer_score: 4 })
    expect(store.get('/a.jpg')?.mutable_metric_keys).toEqual(['reviewer_score'])

    store.patch(
      { path: '/a.jpg', metrics: {} },
      { replaceMutableMetrics: true },
    )
    expect(store.get('/a.jpg')?.metrics).toEqual({ static_score: 0.8 })
    expect(store.get('/a.jpg')?.mutable_metric_keys).toEqual([])
  })

  it('retains active entities and bounds unreferenced entities by count and TTL', () => {
    let now = 0
    const store = new BrowseEntityStore(() => now, 2, 100)
    const selection = store.subscribe(['/a.jpg'], vi.fn())
    store.ingest([item('/a.jpg'), item('/b.jpg'), item('/c.jpg'), item('/d.jpg')])

    expect(store.get('/a.jpg')).toBeDefined()
    expect(store.evict('/a.jpg')).toBe(false)
    expect(store.size()).toBe(3)

    now = 10
    store.ingest([item('/c.jpg')])
    store.ingest([item('/e.jpg')])
    expect(store.get('/c.jpg')).toBeDefined()
    expect(store.get('/d.jpg')).toBeUndefined()

    now = 101
    expect(store.prune()).toEqual([])
    now = 110
    expect(store.prune()).toEqual(['/c.jpg', '/e.jpg'])
    expect(store.size()).toBe(1)
    expect(store.get('/a.jpg')).toBeDefined()

    store.unsubscribe([selection])
    now = 211
    store.prune()
    expect(store.size()).toBe(0)
  })
})
