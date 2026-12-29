import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { Check } from 'lucide-react'
import { api } from '../../../api/client'
import { itemDetailQueryKey } from '../../../api/items'
import { getBrowseRequestBudgetSnapshot } from '../../../api/requestBudget'
import { thumbnailObjectUrlCache } from '../../../features/browse/model/thumbnailObjectUrlCache'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../../lib/constants'
import * as downloads from '../../../lib/download'
import type { BrowseItemPayload, StarRating } from '../../../lib/types'
import { buildMenuItems, isDeviceOnlyLink } from '../AppContextMenuItems'
import { exportFolderMetadata, exportSelectionMetadata, metadataScope, resolveMenuSelection } from '../menuExports'

function browseItem(path: string, star: StarRating = null): BrowseItemPayload {
  return {
    path,
    name: path.split('/').pop() || 'image.jpg',
    mime: 'image/jpeg',
    width: 10,
    height: 8,
    size: 123,
    has_thumbnail: true,
    has_metadata: true,
    star,
    notes: null,
  }
}

afterEach(() => vi.restoreAllMocks())

describe('gallery link reachability', () => {
  it('recognizes browser-normalized loopback and wildcard hosts', () => {
    for (const host of [
      'LOCALHOST.', 'gallery.localhost', '127.0.0.1', '127.2', '127.255.3.8', '0.0.0.0',
      '[::]', '[::1]', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]', '[::ffff:0.0.0.0]',
    ]) {
      expect(isDeviceOnlyLink(`http://${host}:7517/#/wildlife`), host).toBe(true)
    }
  })

  it('leaves LAN addresses and other hosts alone regardless of the path or query', () => {
    for (const host of [
      '192.168.0.12', '10.0.0.1', 'laptop.local', 'gallery.test', 'localhost.example',
      '127.example', '127.0.0.1.example', '[2001:db8::1]', '[::ffff:192.168.0.1]',
    ]) {
      expect(isDeviceOnlyLink(`https://${host}/?q=127.0.0.1#!/localhost/photo.jpg`), host).toBe(false)
    }
  })
})

describe('context menu actions', () => {
  const options = {
    ctx: { kind: 'tree' as const, anchor: { x: 0, y: 0 }, payload: { path: '/' } },
    canFindSimilar: true,
    refreshEnabled: true,
    selectionReady: true,
    run: vi.fn(),
  }
  const grid = (...paths: string[]) => ({ kind: 'grid' as const, anchor: { x: 0, y: 0 }, payload: { paths } })

  it('downloads the viewed photo outside the loaded selection without offering grid commands', () => {
    const run = vi.fn()
    const items = buildMenuItems({
      ...options,
      ctx: { kind: 'viewer', anchor: options.ctx.anchor, payload: { paths: ['/last.jpg'] } },
      selectionReady: false, canOpenViewer: true, canGoToPosition: true,
      filteredView: true, hasViewLink: true, run,
    })
    expect(items.map(item => item.label)).toEqual([
      'Download original', 'Copy image link in results', 'Copy image link in full folder',
    ])
    expect(items.some(item => item.disabled)).toBe(false)
    items[0].onClick()
    expect(run).toHaveBeenCalledWith('download')
  })

  it('omits inapplicable commands for static folders, missing embeddings and groups', () => {
    const folder = buildMenuItems({ ...options, refreshEnabled: false })
    expect(folder.map((item) => item.label)).toEqual([
      'Copy folder link', 'Export folder metadata (CSV)', 'Export folder metadata (JSON)',
    ])
    const single = buildMenuItems({ ...options, ctx: grid('/a.jpg') })
    expect(single[0].label).toBe('Find similar')
    expect(single.map(item => item.label)).toContain('Copy image link')
    expect(buildMenuItems({ ...options, ctx: grid('/a.jpg', '/b.jpg') })
      .some(item => item.label.includes('link'))).toBe(false)
    single[0].onClick()
    expect(options.run).toHaveBeenCalledWith('similar')
    expect(buildMenuItems({ ...options, ctx: grid('/a.jpg'), canFindSimilar: false })[0].label).toBe('Download original')
    expect(buildMenuItems({ ...options, ctx: grid('/a.jpg', '/b.jpg') })[0].label).toBe('Download ZIP (2)')
    expect(buildMenuItems({ ...options, ctx: grid() })).toEqual([])
  })

  it('opens one photo from the menu when the corner shortcut is unavailable', () => {
    const menu = { ...options, canOpenViewer: true, run: vi.fn() }
    const single = buildMenuItems({ ...menu, ctx: grid('/a.jpg') })
    expect(single[0].label).toBe('Open in viewer')
    single[0].onClick()
    expect(menu.run).toHaveBeenCalledWith('view')
    const batch = buildMenuItems({ ...menu, ctx: grid('/a.jpg', '/b.jpg') })
    expect(batch.map(item => item.label)).not.toContain('Open in viewer')
  })

  it('offers a position jump from photo actions while keeping ordered picks', () => {
    const jump = { ...options, canGoToPosition: true, run: vi.fn() }
    expect(buildMenuItems(jump).some(item => item.label === 'Go to position')).toBe(false)
    for (const ctx of [grid('/one'), grid('/one', '/two')]) {
      const item = buildMenuItems({ ...jump, ctx }).find(item => item.label === 'Go to position')
      expect(item?.disabled).toBe(false)
      item!.onClick()
    }
    expect(jump.run).toHaveBeenCalledTimes(2)
    expect(jump.run).toHaveBeenCalledWith('position')
  })

  it('names the full folder when a link omits active filters', () => {
    const filtered = { ...options, filteredView: true }
    const folder = buildMenuItems(filtered)
    expect(folder.map(item => item.label)).toContain('Copy full folder link')
    expect(buildMenuItems({ ...filtered, ctx: grid('/a.jpg') }).map(item => item.label))
      .toContain('Copy image link in full folder')
    const copied = buildMenuItems({ ...filtered, copied: 'copy-link' })
    expect(copied[1].label).toBe('Folder link copied')
  })

  it('identifies the grid order on the actual destination when the viewer follows an earlier sort', () => {
    const viewer = {
      ...options, previousOrder: true,
      ctx: { kind: 'viewer' as const, anchor: options.ctx.anchor, payload: { paths: ['/last.jpg'] as [string] } },
    }
    const labels = (filteredView: boolean, hasViewLink: boolean) =>
      buildMenuItems({ ...viewer, filteredView, hasViewLink }).slice(1).map(item => item.label)
    expect(labels(false, false)).toEqual(['Copy image link in grid order'])
    expect(labels(true, true)).toEqual(['Copy image link in grid order', 'Copy image link in full folder'])
    expect(labels(true, false)).toEqual(['Copy image link in full folder'])
  })

  it('offers both destinations only for a single image in shareable results', () => {
    const filtered = { ...options, ctx: grid('/a.jpg'), filteredView: true, hasViewLink: true, run: vi.fn() }
    const links = buildMenuItems(filtered).filter(item => item.label.includes('link'))
    expect(links.map(item => item.label)).toEqual(['Copy image link in results', 'Copy image link in full folder'])
    expect(links[0].icon).not.toBe(links[1].icon)
    links.forEach(item => item.onClick())
    expect(filtered.run.mock.calls).toEqual([['copy-view'], ['copy-link']])
    const copied = buildMenuItems({ ...filtered, copied: 'copy-view' })
    expect(copied.filter(item => item.icon === Check).map(item => item.label)).toEqual(['Image link copied'])
    expect(buildMenuItems({ ...filtered, ctx: grid('/a.jpg', '/b.jpg') }).some(item => item.label.includes('link')))
      .toBe(false)
  })

  it('confirms a local copy only in the activated row', () => {
    const local = { ...options, deviceOnly: true, filteredView: true, hasViewLink: true }
    const message = 'Link copied for this device only'
    const links = (menu: ReturnType<typeof buildMenuItems>) => menu.slice(1, 3).map(item => item.label)
    expect(links(buildMenuItems({ ...local, copied: 'copy-view' }))).toEqual([message, 'Copy full folder link'])
    expect(links(buildMenuItems({ ...local, copied: 'copy-link' }))).toEqual(['Copy view link', message])
    const image = { ...options, ctx: grid('/a.jpg'), copied: 'copy-link' as const }
    expect(buildMenuItems({ ...image, deviceOnly: true })[2].label).toBe(message)
    expect(buildMenuItems(image)[2].label).toBe('Image link copied')
  })

  it('offers a separate full folder only when the view link actually filters it', () => {
    const sorted = { ...options, hasViewLink: true }
    const filtered = { ...sorted, filteredView: true }
    const labels = (menu: ReturnType<typeof buildMenuItems>) => menu.map(item => item.label).filter(s => s.includes('link'))
    expect(labels(buildMenuItems(sorted))).toEqual(['Copy view link'])
    expect(labels(buildMenuItems(filtered))).toEqual(['Copy view link', 'Copy full folder link'])
    expect(labels(buildMenuItems({ ...filtered, copied: 'copy-view' })))
      .toEqual(['View link copied', 'Copy full folder link'])
    expect(labels(buildMenuItems({ ...filtered, copied: 'copy-link' })))
      .toEqual(['Copy view link', 'Folder link copied'])
    const pending = buildMenuItems({ ...filtered, pending: 'copy-view' })
    expect(pending.every(item => item.disabled)).toBe(true)
    expect(pending[1]).toMatchObject({ label: 'Copying…', pending: true })
  })

  it('keeps pending commands in place and disables competing actions', () => {
    const ready = buildMenuItems(options)
    expect(ready[0]).toMatchObject({ label: 'Refresh', disabled: false })
    for (const pending of ['refresh', 'copy-link', 'csv', 'json'] as const) {
      const menu = buildMenuItems({ ...options, pending })
      expect(menu).toHaveLength(ready.length)
      expect(menu.every((item) => item.disabled)).toBe(true)
      expect(menu.filter((item) => item.pending)).toHaveLength(1)
      expect(menu.map((item) => item.label).filter((label) => label.endsWith('…'))).toHaveLength(1)
    }
    const unresolved = buildMenuItems({ ...options, ctx: grid('/a.jpg', '/b.jpg'), selectionReady: false })
    expect(unresolved.every((item) => item.disabled)).toBe(true)
  })

  it('blocks only metadata commands for edits affecting the requested files or folder', () => {
    const ctx = grid('/Travel/first.jpg', '/Travel/second.jpg')
    const affected = metadataScope(ctx)
    expect(affected('/Travel/second.jpg')).toBe(true)
    expect(affected('/Travel/other.jpg')).toBe(false)
    const inFolder = metadataScope({ ...options.ctx, payload: { path: '/Travel' } })
    expect(inFolder('/Travel/nested/other.jpg')).toBe(true)
    expect(inFolder('/Travelogue/first.jpg')).toBe(false)
    expect(metadataScope(options.ctx)('/Travelogue/first.jpg')).toBe(true)
    for (const [target, scope] of [
      [ctx, 'selection metadata'],
      [grid('/Travel/first.jpg'), 'metadata'],
      [options.ctx, 'folder metadata'],
    ] as const) {
      const menu = buildMenuItems({ ...options, ctx: target, metadataBlocked: true })
      expect(menu.filter((item) => item.disabled).map((item) => item.label)).toEqual([
        `Export ${scope} (CSV)`, `Export ${scope} (JSON)`,
      ])
    }
  })
})

describe('selection metadata', () => {
  const a = {
    ...browseItem('/Alpine/IMG.jpg', 0),
    name: 'private-source.jpg',
    tags: ['golden hour', 'été'],
    notes: 'A "quiet",\nnight',
    size: 0,
    source: 'https://invalid.test/signed?private=1',
    url: 'https://invalid.test/signed?private=2',
    categoricals: { private: 'hidden' },
  }
  const b = browseItem('/港/IMG.jpg')
  const paths = [a.path, b.path]

  it('uses the visible order and the full path, retaining only intended fields', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const selection = resolveMenuSelection(paths, [a, b], [b.path, a.path])
    expect(selection).toEqual([b, a])
    expect(exportSelectionMetadata(selection!, 'json')).toBeUndefined()
    expect(download).toHaveBeenCalledTimes(1)
    const [blob, name] = download.mock.calls[0]
    expect(name).toMatch(/^metadata_selection_[\dTZ-]+\.json$/)
    const rows = JSON.parse(await blob.text())
    expect(rows[0]).toMatchObject({ path: b.path, folder: '/港', star: null, tags: [], notes: '' })
    expect(rows[1]).toEqual({
      path: a.path, folder: '/Alpine', name: 'IMG.jpg', star: 0, type: 'image/jpeg',
      size: 0, width: 10, height: 8, tags: a.tags, notes: a.notes,
    })
  })

  it('preserves quotes, line breaks, multi-word tags and zeros in CSV', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    exportSelectionMetadata([a, b], 'csv')
    const csv = await download.mock.calls[0][0].text()
    expect(csv).toContain('"0","image/jpeg","0","10","8","golden hour, été","A ""quiet"",\nnight"')
    expect(csv).toContain('"/港/IMG.jpg","/港","IMG.jpg","","image/jpeg"')
    expect(csv).not.toContain('private')
  })

  it('leaves unmeasured dimensions blank in CSV and null in JSON without fetching originals', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'))
    const items = [
      { ...browseItem('/prediction_95.jpg', 0), width: 0, height: 0, size: 49784 },
      { ...browseItem('/partial.jpg'), width: 1000, height: -1 },
    ]
    exportSelectionMetadata(items, 'csv')
    exportSelectionMetadata(items, 'json')
    const csv = await download.mock.calls[0][0].text()
    expect(csv).toContain('"0","image/jpeg","49784","","","",""')
    expect(csv).toContain('"image/jpeg","123","1000","","",""')
    const rows = JSON.parse(await download.mock.calls[1][0].text())
    expect(rows).toMatchObject([
      { star: 0, type: 'image/jpeg', size: 49784, width: null, height: null },
      { width: 1000, height: null },
    ])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uses only missing measurements from the current Inspector without replacing live annotations', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'))
    const client = new QueryClient()
    const scope = 'alternate-2'
    const item = { ...a, width: 0, height: 0, size: 49784, hash: 'current' }
    const measured = { ...item, width: 1000, height: 820, notes: 'stale', tags: [], star: 5 }
    client.setQueryData(itemDetailQueryKey(a.path, scope), measured)
    client.setQueryData(itemDetailQueryKey(b.path, 'source-1'), b)
    exportSelectionMetadata([item, { ...b, width: 0, height: 0 }], 'json', { client, scope })
    exportSelectionMetadata([item], 'csv', { client, scope })
    const text = await download.mock.calls[0][0].text()
    expect(JSON.parse(text)).toMatchObject([
      { path: a.path, width: 1000, height: 820, star: 0, notes: a.notes, tags: a.tags },
      { path: b.path, width: null, height: null },
    ])
    expect(text).not.toContain('private')
    expect(await download.mock.calls[1][0].text()).toContain('"0","image/jpeg","49784","1000","820"')
    for (const mismatch of [{ size: 15 }, { hash: 'old' }, { mime: 'image/png' }, { path: b.path }]) {
      client.setQueryData(itemDetailQueryKey(a.path, scope), { ...measured, ...mismatch })
      exportSelectionMetadata([item], 'json', { client, scope })
      const rows = JSON.parse(await download.mock.lastCall![0].text())
      expect(rows[0]).toMatchObject({ width: null, height: null })
    }
    expect(fetch).not.toHaveBeenCalled()
    client.clear()
  })

  it('corrects rotated photo dimensions without replacing unrelated or conflicting values', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'))
    vi.spyOn(thumbnailObjectUrlCache, 'peekDimensions').mockReturnValue({ width: 1000, height: 820 })
    const rotated = { ...a, path: '/rotated.jpg', width: 820, height: 1000 }
    exportSelectionMetadata([a, { ...b, width: 0, height: 0 }, { ...a, path: '/partial.jpg', height: 0 }, rotated], 'json')
    exportSelectionMetadata([rotated], 'csv')
    expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject([
      { path: a.path, width: 10, height: 8 },
      { path: b.path, width: 1000, height: 820 },
      { path: '/partial.jpg', width: 10, height: null },
      { path: rotated.path, width: 1000, height: 820 },
    ])
    expect(await download.mock.calls[1][0].text()).toContain('"image/jpeg","0","1000","820"')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('exports escaped logical filenames instead of physical source names in both formats', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const name = 'Étude "山, 海" № 2.jpg'
    const item = { ...a, path: `/港/${name}` }
    exportSelectionMetadata([item], 'csv')
    exportSelectionMetadata([item], 'json')
    const csv = await download.mock.calls[0][0].text()
    expect(csv).toContain('"/港/Étude ""山, 海"" № 2.jpg","/港","Étude ""山, 海"" № 2.jpg"')
    expect(csv).not.toContain(a.name)
    const json = await download.mock.calls[1][0].text()
    expect(JSON.parse(json)).toMatchObject([{ path: item.path, folder: '/港', name }])
    expect(json).not.toContain(a.name)
  })

  it('rejects a stale, partial or duplicated selection', () => {
    expect(resolveMenuSelection(paths, [a], paths)).toBeNull()
    expect(resolveMenuSelection(paths, [a, b], [a.path])).toBeNull()
    expect(resolveMenuSelection(paths, [a, b], [a.path, a.path])).toBeNull()
    expect(resolveMenuSelection([a.path], [b], [b.path])).toBeNull()
    expect(resolveMenuSelection([], [], [])).toBeNull()
  })
})

describe('recursive folder metadata', () => {
  const limit = BACKEND_BROWSE_PAGE_SIZE
  const order = { sort: { kind: 'builtin', key: 'row', dir: 'asc' }, randomSeed: 987 } as const
  const first = {
    version: 1 as const, path: '/', generated_at: 'v1', offset: 0, scope_total: limit + 1, filtered_total: limit + 1,
    limit, generation_token: 'generation-1', order_token: 'alphabetical', request_token: 'first',
    dependency_manifest: { fields: [], metric_keys: [], categorical_keys: [], unknown: false },
    items: Array.from({ length: limit }, (_, i) => browseItem(`/${i}.jpg`)),
    folders: [], metric_keys: [], categorical_keys: [],
  }
  const last = {
    ...first, offset: limit,
    items: [{ ...browseItem('/nested/final.jpg', 4), width: 0, height: 0, tags: ['last'], notes: 'Keep' }],
  }

  it.each(['csv', 'json'] as const)('writes a single complete %s across bounded pages', async (format) => {
    const controller = new AbortController()
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const queryFolder = vi.spyOn(api, 'queryFolder').mockResolvedValueOnce(first).mockResolvedValueOnce(last)
    await exportFolderMetadata('/', order, format, controller.signal)
    expect(queryFolder.mock.calls).toEqual([0, limit].map((offset) => [
      {
        path: '/', recursive: true, offset, limit, sort: order.sort, filters: { and: [] },
        projection: { metric_keys: [], categorical_keys: [] },
        text_query: null, random_seed: null, derived_metric: null, unsupported_metric_intent: null,
      },
      { signal: controller.signal, analysisChannel: 'folder-export' },
    ]))
    expect(download).toHaveBeenCalledTimes(1)
    const [blob, name] = download.mock.calls[0]
    expect(name).toMatch(/^metadata_root_/)
    const result = await blob.text()
    if (format === 'csv') {
      expect(result.split('\n')).toHaveLength(limit + 2)
      expect(result.endsWith('"123","","","last","Keep"')).toBe(true)
    } else {
      const rows = JSON.parse(result)
      expect(rows).toHaveLength(limit + 1)
      expect(rows[limit]).toMatchObject({ star: 4, width: null, height: null, tags: ['last'], notes: 'Keep' })
    }
  })

  it('exports a valid empty folder', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    vi.spyOn(api, 'queryFolder').mockResolvedValue({ ...first, scope_total: 0, filtered_total: 0, items: [] })
    await exportFolderMetadata('/', order, 'json', new AbortController().signal)
    expect(JSON.parse(await download.mock.calls[0][0].text())).toEqual([])
  })

  it('never saves a partial file after a folder change or cancellation', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const queryFolder = vi.spyOn(api, 'queryFolder').mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...last, generated_at: 'v2' })
    await expect(exportFolderMetadata('/', order, 'csv', new AbortController().signal)).rejects.toThrow('folder changed')
    const controller = new AbortController()
    queryFolder.mockImplementationOnce(async () => {
      controller.abort()
      return first
    })
    await exportFolderMetadata('/', order, 'csv', controller.signal)
    expect(queryFolder).toHaveBeenCalledTimes(3)
    expect(download).not.toHaveBeenCalled()
  })

  it('keeps the random seed while excluding view filters and selection anchors', async () => {
    vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const query = vi.spyOn(api, 'queryFolder').mockResolvedValue({ ...first, scope_total: 0, filtered_total: 0, items: [] })
    const view = {
      sort: { kind: 'builtin', key: 'random', dir: 'desc' } as const, randomSeed: 17,
      anchorPath: '/test.jpg', textQuery: 'review', filters: { and: [{ starsIn: { values: [5] } }] },
    }
    await exportFolderMetadata('/', view, 'csv', new AbortController().signal)
    const [request] = query.mock.calls[0]
    expect(request).toMatchObject({ sort: view.sort, random_seed: 17, text_query: null, filters: { and: [] } })
    expect(request).not.toHaveProperty('anchor_path')
  })

  it('does not combine two orders when ratings change between pages', async () => {
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    vi.spyOn(api, 'queryFolder').mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...last, generation_token: 'generation-2' })
    const ratings = { sort: { kind: 'builtin', key: 'rating', dir: 'desc' } } as const
    await expect(exportFolderMetadata('/', ratings, 'json', new AbortController().signal)).rejects.toThrow('folder changed')
    expect(download).not.toHaveBeenCalled()
  })

  it('releases active and queued folder requests when dismissed', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('Expected an abortable request')
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const jobs = [new AbortController(), new AbortController(), new AbortController()]
    const exports = jobs.map((job) => exportFolderMetadata('/', order, 'json', job.signal))
    const completed = Promise.allSettled(exports)
    expect(getBrowseRequestBudgetSnapshot().queued.folders).toBe(1)
    for (const job of jobs.reverse()) job.abort()
    expect((await completed).every((result) => result.status === 'rejected')).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(getBrowseRequestBudgetSnapshot()).toMatchObject({ inflight: { folders: 0 }, queued: { folders: 0 } })
  })
})
