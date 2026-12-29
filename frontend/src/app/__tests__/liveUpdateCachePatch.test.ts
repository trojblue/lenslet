import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import {
  itemDetailQueryKey,
  setSidecarQueryDataForPath,
  sidecarQueryKey,
  updateItemDetailQueryDataForPath,
} from '../../api/items'
import type {
  BrowseFolderPayload,
  BrowseItemPayload,
  BrowseSearchResultsPayload,
  Sidecar,
} from '../../lib/types'
import {
  ItemQueryPathIndex,
  patchIndexedItemQueries,
} from '../model/appShellStateSync'

function makeItem(path: string, overrides: Partial<BrowseItemPayload> = {}): BrowseItemPayload {
  return {
    path,
    name: path.split('/').pop() ?? path,
    mime: 'image/jpeg',
    width: 100,
    height: 100,
    size: 1,
    has_thumbnail: true,
    has_metadata: true,
    ...overrides,
  }
}

function makeFolder(path: string, items: BrowseItemPayload[]): BrowseFolderPayload {
  return {
    version: 1,
    path,
    generated_at: '2026-03-07T00:00:00Z',
    metric_keys: [],
    categorical_keys: [],
    items,
    folders: [],
  }
}

function makeSearch(items: BrowseItemPayload[]): BrowseSearchResultsPayload {
  return { items }
}

function makeBrowseQueryPages(items: BrowseItemPayload[]) {
  return {
    pages: [{
      version: 1,
      path: '/shots',
      generated_at: '2026-03-07T00:00:00Z',
      generation_token: 'gen',
      order_token: 'order',
      request_token: 'req',
      scope_total: items.length,
      filtered_total: items.length,
      offset: 0,
      limit: 1000,
      item_paths: items.map((item) => item.path),
      folders: [],
      metric_keys: [],
      categorical_keys: [],
      dependency_manifest: {
        fields: ['added_at'],
        metric_keys: [],
        categorical_keys: [],
        unknown: false,
      },
    }],
    pageParams: [0],
  }
}

describe('live update cache patching', () => {
  it('updates every scoped Inspector cache for one path', () => {
    const queryClient = new QueryClient()
    const path = '/shots/a.jpg'
    const item = makeItem(path, { notes: 'old note' })
    const sidecar: Sidecar = {
      v: 1,
      tags: ['live'],
      notes: 'live note',
      version: 2,
      updated_at: '2026-07-19T00:00:00Z',
      updated_by: 'remote',
    }
    const tableFields = { source_alt: '/shots/a.jpg' }
    for (const scope of ['scope-a', 'scope-b']) {
      queryClient.setQueryData(itemDetailQueryKey(path, scope), item)
      queryClient.setQueryData(sidecarQueryKey(path, scope), {
        ...sidecar,
        notes: 'old note',
        table_fields: tableFields,
      })
    }

    updateItemDetailQueryDataForPath(queryClient, path, (current) => (
      current ? { ...current, notes: sidecar.notes } : current
    ))
    setSidecarQueryDataForPath(queryClient, path, sidecar)

    for (const scope of ['scope-a', 'scope-b']) {
      expect(queryClient.getQueryData<BrowseItemPayload>(itemDetailQueryKey(path, scope))?.notes)
        .toBe('live note')
      expect(queryClient.getQueryData<Sidecar>(sidecarQueryKey(path, scope))).toMatchObject(sidecar)
      expect(queryClient.getQueryData<Sidecar>(sidecarQueryKey(path, scope))?.table_fields)
        .toEqual(tableFields)
    }
  })

  it('patches only folder/search queries that already contain the item path', () => {
    const queryClient = new QueryClient()
    const itemA = makeItem('/shots/a.jpg', { star: 1 })
    const itemB = makeItem('/shots/b.jpg', { star: 2 })
    const itemC = makeItem('/archive/c.jpg', { star: 3 })

    const folderShots = makeFolder('/shots', [itemA, itemB])
    const folderArchive = makeFolder('/archive', [itemC])
    const searchB = makeSearch([itemB])

    queryClient.setQueryData(['folder', '/shots'], folderShots)
    queryClient.setQueryData(['folder', '/archive'], folderArchive)
    queryClient.setQueryData(['search', 'b', '/'], searchB)

    const index = new ItemQueryPathIndex()
    index.seed(queryClient.getQueryCache().getAll())

    patchIndexedItemQueries(queryClient, index, {
      path: '/shots/b.jpg',
      star: 5,
      notes: 'fresh note',
      tags: ['light', 'forest'],
    })

    const nextFolderShots = queryClient.getQueryData<BrowseFolderPayload>(['folder', '/shots'])
    const nextFolderArchive = queryClient.getQueryData<BrowseFolderPayload>(['folder', '/archive'])
    const nextSearchB = queryClient.getQueryData<BrowseSearchResultsPayload>(['search', 'b', '/'])

    expect(nextFolderShots).not.toBe(folderShots)
    expect(nextSearchB).not.toBe(searchB)
    expect(nextFolderArchive).toBe(folderArchive)
    expect(nextFolderShots?.items[1].star).toBe(5)
    expect(nextFolderShots?.items[1].notes).toBe('fresh note')
    expect(nextFolderShots?.items[1].tags).toEqual(['light', 'forest'])
    expect(nextSearchB?.items[0].star).toBe(5)
    expect(nextSearchB?.items[0].notes).toBe('fresh note')
    expect(nextSearchB?.items[0].tags).toEqual(['light', 'forest'])
  })

  it('does not rewrite normalized backend browse-query pages', () => {
    const queryClient = new QueryClient()
    const itemA = makeItem('/shots/a.jpg', { star: 1 })
    const itemB = makeItem('/shots/b.jpg', { star: 2 })
    const queryKey = [
      'folder-query',
      [
        'analysis-query',
        '/shots',
        'recursive',
        { and: [] },
        { kind: 'builtin', key: 'added', dir: 'desc' },
        '',
        null,
        null,
        null,
      ],
      0,
      1000,
      null,
    ]
    const browseQuery = makeBrowseQueryPages([itemA, itemB])

    queryClient.setQueryData(queryKey, browseQuery)

    const index = new ItemQueryPathIndex()
    index.seed(queryClient.getQueryCache().getAll())

    patchIndexedItemQueries(queryClient, index, {
      path: '/shots/b.jpg',
      star: 5,
      notes: 'backend note',
    })

    const nextBrowseQuery = queryClient.getQueryData<typeof browseQuery>(queryKey)
    expect(nextBrowseQuery).toBe(browseQuery)
  })

  it('keeps overlapping search and folder membership through refetches, edits and removal', () => {
    const client = new QueryClient()
    const folder = ['folder', '/shots']
    const search = ['search', 'shots', '/']
    const a = makeItem('/shots/a.jpg')
    const b = makeItem('/shots/b.jpg')
    client.setQueryData(folder, makeFolder('/shots', [a, b]))
    const index = new ItemQueryPathIndex()
    const stop = index.subscribe(client)
    client.setQueryData(search, makeSearch([a]))
    void client.invalidateQueries({ queryKey: folder })
    patchIndexedItemQueries(client, index, { path: a.path, star: 4 })
    expect(client.getQueryData<BrowseFolderPayload>(folder)?.items[0].star).toBe(4)
    expect(client.getQueryData<BrowseSearchResultsPayload>(search)?.items[0].star).toBe(4)
    client.setQueryData(folder, makeFolder('/shots', [b]))
    expect(index.getQueryKeys(a.path)).toEqual([search])
    expect(index.getQueryKeys(b.path)).toEqual([folder])
    client.removeQueries({ queryKey: search })
    expect(index.getQueryKeys(a.path)).toEqual([])
    client.setQueryData(folder, makeFolder('/shots', []))
    expect(index.getQueryKeys(b.path)).toEqual([])
    stop()
  })

  it('drops stale memberships after a query result set changes', () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(['search', 'shots', '/'], makeSearch([makeItem('/shots/a.jpg')]))

    const index = new ItemQueryPathIndex()
    index.seed(queryClient.getQueryCache().getAll())

    queryClient.setQueryData(['search', 'shots', '/'], makeSearch([makeItem('/shots/z.jpg')]))
    const updatedQuery = queryClient.getQueryCache().getAll()[0]
    index.syncQuery(updatedQuery)

    patchIndexedItemQueries(queryClient, index, {
      path: '/shots/a.jpg',
      star: 4,
    })

    const nextSearch = queryClient.getQueryData<BrowseSearchResultsPayload>(['search', 'shots', '/'])
    expect(nextSearch?.items[0].path).toBe('/shots/z.jpg')
    expect(nextSearch?.items[0].star).toBeUndefined()
  })

  it('does not rewrite normalized membership for conclusive filter mismatches', () => {
    const queryClient = new QueryClient()
    const queryKey = [
      'folder-query',
      [
        'analysis-query',
        '/shots',
        'recursive',
        { and: [{ starsIn: { values: [0] } }] },
        { kind: 'builtin', key: 'added', dir: 'desc' },
        '',
        null,
        null,
        null,
      ],
      0,
      1000,
      null,
    ]
    queryClient.setQueryData(queryKey, makeBrowseQueryPages([
      makeItem('/shots/unrated.jpg', { star: null }),
      makeItem('/shots/unrelated.jpg', { star: 1 }),
    ]))
    const index = new ItemQueryPathIndex()
    index.seed(queryClient.getQueryCache().getAll())

    patchIndexedItemQueries(
      queryClient,
      index,
      { path: '/shots/unrated.jpg', star: 1 },
    )

    const next = queryClient.getQueryData<ReturnType<typeof makeBrowseQueryPages>>(queryKey)
    expect(next?.pages[0].item_paths).toEqual(['/shots/unrated.jpg', '/shots/unrelated.jpg'])
    expect(next?.pages[0].filtered_total).toBe(2)
  })
})
