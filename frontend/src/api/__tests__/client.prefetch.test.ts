import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../../lib/__tests__/fixtures'
import { mockAbortableFetch } from './browser'
import { api } from '../client'
import { thumbnailPreview } from '../media'
import { BlobLRUCache, fileCache, previewCache, thumbCache } from '../../lib/blobCache'
import { mediaErrorFromUnknown } from '../../lib/mediaResourceState'
import { getBrowseRequestBudgetSnapshot, resetBrowseRequestBudgetForTests, runWithRequestBudget } from '../requestBudget'

function resetPrefetchTestState(): void {
  fileCache.clear()
  previewCache.clear()
  thumbCache.clear()
  resetBrowseRequestBudgetForTests()
  vi.restoreAllMocks()
}

function trackTransfers() {
  const started: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    started.push(new URL(String(url), 'http://localhost').searchParams.get('path')!)
    return new Response('image')
  })
  return started
}

function stallSupersededTransfers() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(url =>
    String(url).includes('next.jpg') ? Promise.resolve(new Response('next')) : new Promise(() => {}),
  )
}

describe('file prefetch api contract', () => {
  beforeEach(resetPrefetchTestState)
  afterEach(resetPrefetchTestState)

  it('upgrades a compact thumbnail only once and keeps the sharper response on shrink', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('small', { headers: { 'X-Lenslet-Thumbnail': 'compact' } }))
      .mockResolvedValueOnce(new Response('full'))
    const path = '/small & large.jpg'
    await api.prefetchThumb(path, undefined, true)
    const small = await api.getThumb(path)
    const large = await api.getThumb(path, undefined, 'prefetch', 'standard')
    expect(await small.text()).toBe('small')
    expect(await large.text()).toBe('full')
    thumbCache.discard(path, small)
    expect(await api.getThumb(path, undefined, 'visible', 'compact')).toBe(large)
    expect(thumbCache.getTotalBytes()).toBe(large.size)
    expect(fetch.mock.calls.map(([url]) => new URL(String(url), 'http://localhost').search)).toEqual([
      '?path=%2Fsmall%20%26%20large.jpg&compact=1', '?path=%2Fsmall%20%26%20large.jpg',
    ])
  })

  it('accepts a warm standard thumbnail in response to a compact request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('warm'))
    const blob = await api.getThumb('/a.jpg', undefined, 'visible', 'compact')
    expect(await api.getThumb('/a.jpg', undefined, 'visible', 'standard')).toBe(blob)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('skips prefetch for non-viewer/non-compare contexts', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    // @ts-expect-error verifies the runtime guard for malformed callers.
    await api.prefetchFile('/a.jpg', 'invalid')

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(fileCache.has('/a.jpg')).toBe(false)
  })

  it('sends prefetch context header and caches the blob when successful', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200, headers: { 'content-type': 'image/jpeg' } }),
    )

    await api.prefetchFile('/b.jpg', 'viewer')

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(String(url)).toContain('/file?path=%2Fb.jpg')
    expect((init?.headers as Record<string, string>)['x-lenslet-prefetch']).toBe('viewer')
    expect(fileCache.has('/b.jpg')).toBe(true)
  })

  it('prioritizes a chosen photo and promotes its queued neighbor request without a second transfer', async () => {
    const started = trackTransfers()
    const occupied = Array.from({ length: getBrowseRequestBudgetSnapshot().limits.file }, (_, i) =>
      api.getFile(`/active-${i}.jpg`),
    )
    const near = api.prefetchFile('/near.jpg', 'viewer')
    const far = api.prefetchFile('/far.jpg', 'viewer')
    const selected = api.getFile('/selected.jpg')
    const next = api.getFile('/near.jpg')
    await Promise.all([...occupied, near, far, selected, next])
    expect(started.slice(occupied.length)).toEqual(['/near.jpg', '/selected.jpg', '/far.jpg'])
  })

  it('shares in-flight originals across prefetch, viewer and compare', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Blob(['image'])))
    const first = api.prefetchFile('/next.jpg', 'viewer')
    const other = api.prefetchFile('/next.jpg', 'compare')
    const file = api.getFile('/next.jpg')
    await Promise.all([first, other])
    expect(await (await file).text()).toBe('image')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('shares a compressed transfer across hover, neighbors and viewer while keeping Download independent', async () => {
    const read = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('compressed'))
      .mockResolvedValueOnce(new Response('original'))
    const path = '/large photo.jpg'
    const neighbor = api.prefetchPreview(path)
    const hover = api.getHoverPreview(path, 'standard')
    const viewer = api.getPreview(path)
    hover.abort?.()
    await expect(hover.promise).rejects.toMatchObject({ name: 'AbortError' })
    await neighbor
    expect(await (await viewer).text()).toBe('compressed')
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0]).toMatchObject([
      '/preview?path=%2Flarge%20photo.jpg',
      { redirect: 'error', headers: { 'x-lenslet-prefetch': 'viewer' } },
    ])
    expect(fileCache.has(path)).toBe(false)
    expect(await (await api.getFile(path)).text()).toBe('original')
    expect(await (await api.getPreview(path)).text()).toBe('compressed')
    expect(read).toHaveBeenCalledTimes(2)
    expect(read.mock.calls[1][0]).toBe('/file?path=%2Flarge%20photo.jpg')
  })

  it('shares the fitted preview across a handoff and reuses a larger copy after a resize', async () => {
    const read = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('compact'))
      .mockResolvedValueOnce(new Response('standard'))
    const path = '/large.png'
    const warm = api.prefetchPreview(path, undefined, 'compact')
    const hover = api.getHoverPreview(path, 'compact')
    const first = api.getPreview(path, undefined, 'compact')
    await warm
    expect(await first).toBe(await hover.promise)
    expect(await (await first).text()).toBe('compact')
    const wide = await api.getPreview(path)
    expect(await wide.text()).toBe('standard')
    expect(await api.getPreview(path, undefined, 'compact')).toBe(wide)
    expect(read.mock.calls.map(([url]) => url)).toEqual([
      '/preview?path=%2Flarge.png&edge=1280', '/preview?path=%2Flarge.png',
    ])
    expect(fileCache.has(path)).toBe(false)
  })

  it('only offers a completed, eligible preview without changing thumbnail and download sources', async () => {
    const path = '/photo.jpg'
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async url =>
      new Response(String(url), { headers: { 'X-Lenslet-Thumbnail-Preview-Pixels': String(1280 * 640) } }))
    const pending = api.getPreview(path, undefined, 'compact')
    expect(thumbnailPreview(path, 'compact')).toBeUndefined()
    const blob = await pending
    expect(thumbnailPreview(path, 'compact')).toEqual({ blob, pixels: 1280 * 640 })
    expect(thumbnailPreview(path, 'standard')).toBeUndefined()
    expect(await (await api.getThumb(path)).text()).toContain('/thumb?')
    expect(await (await api.getFile(path)).text()).toContain('/file?')
    read.mockResolvedValueOnce(new Response('wide', { headers: { 'X-Lenslet-Image-Dimensions': '8000x400' } }))
    await api.getPreview(path)
    expect(thumbnailPreview(path, 'compact')).toBeUndefined()
  })

  it('shares active no-store reads without retaining previews, thumbnails or originals', async () => {
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('photo', { headers: { 'cache-control': 'private, No-Store' } }),
    )
    const path = '/restricted.jpg'
    for (const get of [api.getPreview, api.getThumb, api.getFile]) {
      const [a, b] = await Promise.all([get(path), get(path)])
      expect(a).toBe(b)
      expect(await get(path)).not.toBe(a)
    }
    expect(read).toHaveBeenCalledTimes(6)
    await api.prefetchPreview(path)
    await api.prefetchFile(path, 'viewer')
    api.prefetchThumb(path)
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(6)
    previewCache.evictPrefix(path)
    await api.prefetchPreview(path)
    expect(read).toHaveBeenCalledTimes(7)
  })

  it('never caches a stale image column response or blocks the replacement', async () => {
    const conflict = () => new Response(JSON.stringify({ detail: 'image_column_changed' }), { status: 409 })
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => conflict())
    const path = '/photo.jpg'
    const stale = await api.getFile(path).catch(mediaErrorFromUnknown)
    expect(stale).toMatchObject({ status: 409, retryable: true, message: 'The image column changed.' })
    await api.prefetchFile(path, 'viewer')
    await expect(api.getHoverPreview(path).promise).rejects.toMatchObject({ status: 409 })
    await expect(api.getThumb(path)).rejects.toMatchObject({ status: 409 })
    await expect(api.getPreview(path)).rejects.toMatchObject({ status: 409 })
    expect(fileCache.has(path)).toBe(false)
    expect(thumbCache.has(path)).toBe(false)
    expect(previewCache.has(path)).toBe(false)
    read.mockImplementation(async () => new Response('replacement'))
    const file = await api.getFile(path)
    expect(await file.text()).toBe('replacement')
    expect(await api.getHoverPreview(path).promise).toBe(file)
    expect(await (await api.getThumb(path)).text()).toBe('replacement')
    expect(read).toHaveBeenCalledTimes(7)
  })

  it.each(['compare', 'download'])('keeps a shared %s and cached hover when Viewer leaves', async (owner) => {
    const transfer = deferred<Response>()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValue(transfer.promise)
    const viewer = new AbortController()
    const prefetch = api.prefetchFile('/one.jpg', 'viewer', viewer.signal)
    const stale = api.getFile('/one.jpg', viewer.signal)
    const current = api.getFile('/one.jpg', owner === 'compare' ? new AbortController().signal : undefined)
    viewer.abort()
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
    await prefetch
    expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(false)

    transfer.resolve(new Response('shared'))
    const file = await current
    expect(await file.text()).toBe('shared')
    expect(await api.getHoverPreview('/one.jpg').promise).toBe(file)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('releases superseded files without starting their queued prefetches', async () => {
    const fetchSpy = stallSupersededTransfers()
    const old = new AbortController()
    const limit = getBrowseRequestBudgetSnapshot().limits.file
    const stale = api.getFile('/old.jpg', old.signal)
    const prefetches = Array.from({ length: limit + 1 }, (_, i) =>
      api.prefetchFile(`/old-${i}.jpg`, 'compare', old.signal),
    )
    const next = api.getFile('/next.jpg')
    expect(fetchSpy).toHaveBeenCalledTimes(limit)
    old.abort()
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.all(prefetches)
    expect(await (await next).text()).toBe('next')
    expect(fetchSpy).toHaveBeenCalledTimes(limit + 1)
    expect(fetchSpy.mock.calls.slice(0, limit).every(([, init]) => init?.signal?.aborted)).toBe(true)
    expect(getBrowseRequestBudgetSnapshot()).toMatchObject({ inflight: { file: 0 }, queued: { file: 0 } })
  })

  it('does not refetch when file is already cached', async () => {
    fileCache.set('/c.jpg', new Blob([new Uint8Array([9])]))
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await api.prefetchFile('/c.jpg', 'compare')

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('blob cache promise contract', () => {
  it('returns a resolved promise for cache hits without calling the fetcher', async () => {
    const cache = new BlobLRUCache(1024)
    const cached = new Blob([new Uint8Array([1, 2, 3])])
    const fetcher = vi.fn(async () => new Blob([new Uint8Array([9])]))
    cache.set('/cached.jpg', cached)

    const promise = cache.getOrFetch('/cached.jpg', fetcher)

    expect(promise).toBeInstanceOf(Promise)
    await expect(promise).resolves.toBe(cached)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('isolates speculative errors without hiding errors from visible consumers', async () => {
    const cache = new BlobLRUCache(12)
    const preload = cache.prefetch('a', () => Promise.reject(new Error('offline')))
    await expect(cache.getOrFetch('a', async () => new Blob())).rejects.toThrow('offline')
    await expect(preload).resolves.toBeUndefined()
  })

  it('skips repeat speculation after a size underestimate but permits a requested read', async () => {
    const cache = new BlobLRUCache(12)
    await cache.prefetch('a', async () => new Blob(['oversize']), { cacheLimit: 3 })
    expect(cache.has('a')).toBe(false)
    const read = vi.fn(async () => new Blob(['visible']))
    await cache.prefetch('a', read)
    expect(read).not.toHaveBeenCalled()
    await cache.getOrFetch('a', read)
    expect(read).toHaveBeenCalledOnce()
    expect(cache.canPrefetch('a')).toBe(true)
    expect(cache.getTotalBytes()).toBe(7)

    cache.set('a', new Blob(['much too large to store']))
    expect(cache.getTotalBytes()).toBe(0)
    expect(cache.canPrefetch('a')).toBe(false)
    cache.evictPrefix('/a')
    expect(cache.canPrefetch('a')).toBe(true)
  })

  it('never resurrects an evicted file or untracks its replacement on late completion', async () => {
    const cache = new BlobLRUCache(100)
    const old = cache.prefetch('/one', async () => new Blob(['old']))
    cache.evictPrefix('/')
    const transfer = deferred<Blob>()
    const replacement = cache.getOrFetch('/one', () => transfer.promise)
    await old
    expect(cache.has('/one')).toBe(false)
    expect(cache.getOrFetch('/one', async () => new Blob())).toBe(replacement)
    const fresh = new Blob(['new'])
    transfer.resolve(fresh)
    await expect(replacement).resolves.toBe(fresh)
    expect(cache.get('/one')).toBe(fresh)
  })

  it('wakes failed surfaces only for a live, matching cache write', async () => {
    const cache = new BlobLRUCache(1024)
    const recover = vi.fn()
    const stop = cache.onAvailable('/one', recover)
    const row = new AbortController()
    const stale = cache.getOrFetch('/one', async () => new Blob(['old']), { signal: row.signal })
    row.abort()
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
    expect(cache.has('/one')).toBe(false)
    cache.set('/other', new Blob())
    expect(recover).not.toHaveBeenCalled()
    await cache.getOrFetch('/one', async () => new Blob(['new']))
    expect(recover).toHaveBeenCalledTimes(1)
    stop()
    cache.set('/one', new Blob())
    expect(recover).toHaveBeenCalledTimes(1)
  })

  it('converts synchronous fetcher failures into rejected promises', async () => {
    const cache = new BlobLRUCache(1024)

    await expect(
      cache.getOrFetch('/boom.jpg', () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
  })
})

describe('thumb prefetch api contract', () => {
  beforeEach(resetPrefetchTestState)
  afterEach(resetPrefetchTestState)

  it('marks only the current same-origin grid destination at dispatch', async () => {
    vi.stubGlobal('window', { location: new URL('https://gallery.test') })
    vi.stubEnv('VITE_API_BASE', '')
    try {
      const marked: string[] = []
      const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (new Headers(init?.headers).get('x-lenslet-focus') === '1') {
          expect(init?.mode).toBe('same-origin')
          marked.push(new URL(String(url), window.location.origin).searchParams.get('path')!)
        } else {
          expect(init?.mode).toBeUndefined()
        }
        return new Response('image')
      })
      const { thumb: limit } = getBrowseRequestBudgetSnapshot().limits
      const busy = Array.from({ length: limit }, (_, i) => api.getThumb(`/active-${i}.jpg`))
      const previous = api.getThumb('/previous.jpg', undefined, 'demand')
      const next = api.getThumb('/next.jpg', undefined, 'visible')
      thumbCache.setPriority('/previous.jpg', 'visible')
      thumbCache.setPriority('/next.jpg', 'demand')
      await Promise.all([...busy, previous, next, api.getThumb('/next.jpg', undefined, 'demand')])
      expect(read).toHaveBeenCalledTimes(limit + 2)
      await api.prefetchThumb('/idle.jpg')
      await api.getThumb('/focused.jpg', undefined, 'demand')
      vi.stubEnv('VITE_API_BASE', 'https://api.other.test')
      await api.getThumb('/remote.jpg', undefined, 'demand')
      expect(read).toHaveBeenLastCalledWith('https://api.other.test/thumb?path=%2Fremote.jpg', expect.anything())
      expect(marked).toEqual(['/next.jpg', '/focused.jpg'])
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    }
  })

  it('keeps focus first as visible and spare rows trade places without restarting shared downloads', async () => {
    const started = trackTransfers()
    const { thumb: limit } = getBrowseRequestBudgetSnapshot().limits
    const occupied = Array.from({ length: limit }, (_, i) => api.getThumb(`/active-${i}.jpg`))
    const previous = api.getThumb('/previous.jpg')
    const external = api.getThumb('/external.jpg')
    const row = ['/first.jpg', '/second.jpg', '/third.jpg'].map(path => api.getThumb(path, undefined, 'visible'))
    const spare = ['/entering.jpg', '/ahead.jpg'].map(path => api.getThumb(path, undefined, 'prefetch'))
    const neighbor = api.getThumb('/entering.jpg', undefined, 'prefetch')
    const inspector = api.getThumb('/second.jpg')
    // The previous focus and Inspector photo leave the viewport together.
    thumbCache.setPriority('/previous.jpg', 'prefetch')
    thumbCache.setPriority('/second.jpg', 'prefetch')
    // Scroll notifications can precede the new row subscribing.
    thumbCache.prioritize('/external.jpg', 'visible')
    thumbCache.prioritize('/entering.jpg', 'visible')
    thumbCache.prioritize('/third.jpg')
    expect(started).toHaveLength(limit)
    await Promise.all([...occupied, previous, external, ...row, ...spare, neighbor, inspector])
    expect(started.slice(limit)).toEqual([
      '/third.jpg', '/second.jpg', '/external.jpg', '/entering.jpg', '/first.jpg', '/ahead.jpg', '/previous.jpg',
    ])
    expect(getBrowseRequestBudgetSnapshot().peakInflight.thumb).toBe(limit)
  })

  it('shares a transfer through prefetch, a row remount and independent Inspector cancellation', async () => {
    const transfer = deferred<Response>()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValue(transfer.promise)
    const prefetch = new AbortController()
    const inspector = new AbortController()
    const row = new AbortController()
    api.prefetchThumb('/same.jpg', prefetch.signal)
    const stale = api.getThumb('/same.jpg', inspector.signal)
    const visible = api.getThumb('/same.jpg', row.signal)
    prefetch.abort()
    inspector.abort()
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
    row.abort()
    const replacement = api.getThumb('/same.jpg', new AbortController().signal)
    await expect(visible).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(false)
    transfer.resolve(new Response('shared'))
    expect(await (await replacement).text()).toBe('shared')
    expect(thumbCache.has('/same.jpg')).toBe(true)
  })

  it('releases an entire superseded grid even if its transports never resolve', async () => {
    const fetchSpy = stallSupersededTransfers()
    const grid = new AbortController()
    const limit = getBrowseRequestBudgetSnapshot().limits.thumb
    const stale = Array.from({ length: limit + 2 }, (_, i) => api.getThumb(`/old-${i}.jpg`, grid.signal))
    const result = Promise.allSettled(stale)
    const next = api.getThumb('/next.jpg')
    expect(fetchSpy).toHaveBeenCalledTimes(limit)
    grid.abort()
    await expect(api.getThumb('/never.jpg', grid.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect((await result).every(entry => entry.status === 'rejected' && entry.reason.name === 'AbortError')).toBe(true)
    expect(await (await next).text()).toBe('next')
    expect(fetchSpy).toHaveBeenCalledTimes(limit + 1)
    expect(fetchSpy.mock.calls.slice(0, limit).every(([, init]) => init?.signal?.aborted)).toBe(true)
    expect(getBrowseRequestBudgetSnapshot()).toMatchObject({ inflight: { thumb: 0 }, queued: { thumb: 0 } })
  })

  it('times out a stalled response body as a retryable error and frees the slot', async () => {
    vi.useFakeTimers()
    try {
      const response = new Response()
      vi.spyOn(response, 'blob').mockImplementation(() => new Promise(() => {}))
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
      const error = expect(api.getThumb('/slow.jpg')).rejects.toMatchObject({ status: 504 })
      await vi.runOnlyPendingTimersAsync()
      await error
      expect(response.blob).toHaveBeenCalled()
      expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true)
      expect(getBrowseRequestBudgetSnapshot().inflight.thumb).toBe(0)
      expect(thumbCache.has('/slow.jpg')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('prefetches thumbnails when thumb queue is healthy', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob([new Uint8Array([7, 8, 9])]), { status: 200, headers: { 'content-type': 'image/webp' } }),
    )

    await api.prefetchThumb('/thumb-ok.webp')

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][1]?.priority).toBe('low')
    expect(thumbCache.has('/thumb-ok.webp')).toBe(true)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/thumb?path=%2Fthumb-ok.webp')
  })

  it('skips thumbnail prefetch when thumb queue is saturated', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob([new Uint8Array([1])]), { status: 200, headers: { 'content-type': 'image/webp' } }),
    )

    const blockers = Array.from({ length: 300 }, () => {
      const task = runWithRequestBudget('thumb', () => ({
        promise: new Promise<Blob>(() => {}),
      }))
      task.promise.catch(() => {
        // Ignore cleanup cancellation rejections in test.
      })
      return task
    })

    api.prefetchThumb('/thumb-skip.webp')
    await Promise.resolve()

    expect(fetchSpy).not.toHaveBeenCalled()

    for (const task of blockers) {
      task.abort?.()
    }
  })

  it('fetches hover previews from the original file route without thumb cache use', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob([new Uint8Array([4, 5, 6])]), { status: 200, headers: { 'content-type': 'image/jpeg' } }),
    )

    const request = api.getHoverPreview('/hover-preview.jpg')
    const blob = await request.promise

    expect(blob.size).toBe(3)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/file?path=%2Fhover-preview.jpg')
    expect(String(fetchSpy.mock.calls[0][0])).not.toContain('/thumb')
    expect(fileCache.has('/hover-preview.jpg')).toBe(false)
    expect(thumbCache.has('/hover-preview.jpg')).toBe(false)
  })

  it('serves hover previews from existing full-file cache without starting a shared abortable request', async () => {
    fileCache.set('/cached-hover.jpg', new Blob([new Uint8Array([7, 8, 9, 10])]))
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const request = api.getHoverPreview('/cached-hover.jpg')
    const blob = await request.promise

    expect(blob.size).toBe(4)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(request.abort).toBeUndefined()
  })

  it.each([
    { phase: 'pending', restricted: false },
    { phase: 'complete', restricted: false },
    { phase: 'pending', restricted: true },
    { phase: 'complete', restricted: true },
  ])('hands a $phase original to the viewer on activation (no-store: $restricted)', async ({ phase, restricted }) => {
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('photo', {
      headers: { 'cache-control': restricted ? 'no-store' : 'private' },
    }))
    const path = '/active.jpg'
    const hover = api.getHoverPreview(path)
    if (phase === 'complete') await hover.promise
    expect(fileCache.has(path)).toBe(false)
    const shared = phase === 'pending' || !restricted
    hover.claimForViewer?.()
    hover.abort?.() // The grid can disappear before the viewer mounts in the same commit.
    expect(fileCache.hasHandoff(path)).toBe(shared)
    const viewer = api.getFile(path)
    expect(fileCache.hasHandoff(path)).toBe(false)
    const [a, b] = await Promise.all([hover.promise, viewer])
    expect(a === b).toBe(shared)
    expect(read).toHaveBeenCalledTimes(shared ? 1 : 2)
    expect(fileCache.has(path)).toBe(!restricted)
  })

  it('keeps ordinary proxy reads and retired handoffs out of the next direct visit', async () => {
    const path = '/direct.jpg'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('photo'))
    const hover = api.getHoverPreview(path)
    hover.claimForViewer?.()
    fileCache.clear()
    expect(fileCache.hasHandoff(path)).toBe(false)
    await expect(hover.promise).rejects.toMatchObject({ name: 'AbortError' })
    const ordinary = api.getFile(path)
    expect(fileCache.hasHandoff(path)).toBe(false)
    await ordinary
    expect(fileCache.hasHandoff(path)).toBe(false)
  })

  it('releases an activated hover if the viewer closes during the transfer', async () => {
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
    const path = '/abandoned.jpg'
    const hover = api.getHoverPreview(path)
    hover.claimForViewer?.()
    const viewer = new AbortController()
    const current = api.getFile(path, viewer.signal)
    hover.abort?.()
    viewer.abort()
    await expect(current).rejects.toMatchObject({ name: 'AbortError' })
    await expect(hover.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(fileCache.has(path)).toBe(false)
  })

  it('aborts uncached hover file requests without writing to shared caches', async () => {
    const fetchSpy = mockAbortableFetch()

    const request = api.getHoverPreview('/abort-hover.jpg')
    const aborted = expect(request.promise).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.resolve()
    request.abort?.()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/file?path=%2Fabort-hover.jpg')
    expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true)
    await aborted
    expect(fileCache.has('/abort-hover.jpg')).toBe(false)
    expect(thumbCache.has('/abort-hover.jpg')).toBe(false)
  })
})
