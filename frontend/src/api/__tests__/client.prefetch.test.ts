import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../client'
import { BlobLRUCache, fileCache, thumbCache } from '../../lib/blobCache'
import { mediaErrorFromUnknown } from '../../lib/mediaResourceState'
import { getBrowseRequestBudgetSnapshot, resetBrowseRequestBudgetForTests, runWithRequestBudget } from '../requestBudget'

function resetPrefetchTestState(): void {
  fileCache.clear()
  thumbCache.clear()
  resetBrowseRequestBudgetForTests()
  vi.restoreAllMocks()
}

function requireAbortSignal(signal: AbortSignal | null): AbortSignal {
  if (signal === null) {
    throw new Error('expected fetch to receive an abort signal')
  }
  return signal
}

describe('file prefetch api contract', () => {
  beforeEach(resetPrefetchTestState)
  afterEach(resetPrefetchTestState)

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

  it('shares in-flight originals across prefetch, viewer and compare', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Blob(['image'])))
    const first = api.prefetchFile('/next.jpg', 'viewer')
    const other = api.prefetchFile('/next.jpg', 'compare')
    const file = api.getFile('/next.jpg')
    await Promise.all([first, other])
    expect(await (await file).text()).toBe('image')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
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
    expect(fileCache.has(path)).toBe(false)
    expect(thumbCache.has(path)).toBe(false)
    read.mockImplementation(async () => new Response('replacement'))
    const file = await api.getFile(path)
    expect(await file.text()).toBe('replacement')
    expect(await api.getHoverPreview(path).promise).toBe(file)
    expect(await (await api.getThumb(path)).text()).toBe('replacement')
    expect(read).toHaveBeenCalledTimes(6)
  })

  it.each(['compare', 'download'])('keeps a shared %s and cached hover when Viewer leaves', async (owner) => {
    let finish!: (response: Response) => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () => new Promise((resolve) => { finish = resolve }),
    )
    const viewer = new AbortController()
    const prefetch = api.prefetchFile('/one.jpg', 'viewer', viewer.signal)
    const stale = api.getFile('/one.jpg', viewer.signal)
    const current = api.getFile('/one.jpg', owner === 'compare' ? new AbortController().signal : undefined)
    viewer.abort()
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
    await prefetch
    expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(false)

    finish(new Response('shared'))
    const file = await current
    expect(await file.text()).toBe('shared')
    expect(await api.getHoverPreview('/one.jpg').promise).toBe(file)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('releases superseded files without starting their queued prefetches', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      String(url).includes('next.jpg') ? Promise.resolve(new Response('next')) : new Promise(() => {}),
    )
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
    await cache.prefetch('a', async () => new Blob(['oversize']), { cacheLimit: 3 })
    expect(cache.has('a')).toBe(false)
  })

  it('never resurrects an evicted file or untracks its replacement on late completion', async () => {
    const cache = new BlobLRUCache(100)
    const old = cache.prefetch('/one', async () => new Blob(['old']))
    cache.evictPrefix('/')
    let finish!: (blob: Blob) => void
    const replacement = cache.getOrFetch('/one', () => new Promise((resolve) => { finish = resolve }))
    await old
    expect(cache.has('/one')).toBe(false)
    expect(cache.getOrFetch('/one', async () => new Blob())).toBe(replacement)
    const fresh = new Blob(['new'])
    finish(fresh)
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

  it('gives the latest focused thumbnail the next slot without restarting a shared download', async () => {
    const started: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      started.push(new URL(String(url), 'http://localhost').searchParams.get('path')!)
      return new Response('image')
    })
    const { thumb: limit } = getBrowseRequestBudgetSnapshot().limits
    const occupied = Array.from({ length: limit }, (_, i) => api.getThumb(`/active-${i}.jpg`))
    const row = ['/first.jpg', '/second.jpg', '/third.jpg'].map(path => api.getThumb(path, undefined, 'visible'))
    const inspector = api.getThumb('/second.jpg')
    thumbCache.prioritize('/third.jpg')
    expect(started).toHaveLength(limit)
    await Promise.all([...occupied, ...row, inspector])
    expect(started.slice(limit)).toEqual(['/third.jpg', '/second.jpg', '/first.jpg'])
    expect(getBrowseRequestBudgetSnapshot().peakInflight.thumb).toBe(limit)
  })

  it('shares a transfer through prefetch, a row remount and independent Inspector cancellation', async () => {
    let finish!: (response: Response) => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () => new Promise((resolve) => { finish = resolve }),
    )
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
    finish(new Response('shared'))
    expect(await (await replacement).text()).toBe('shared')
    expect(thumbCache.has('/same.jpg')).toBe(true)
  })

  it('releases an entire superseded grid even if its transports never resolve', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      String(url).includes('next.jpg') ? Promise.resolve(new Response('next')) : new Promise(() => {}),
    )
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

    api.prefetchThumb('/thumb-ok.webp')
    await Promise.resolve()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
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

  it('aborts uncached hover file requests without writing to shared caches', async () => {
    let requestSignal: AbortSignal | null = null
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      requestSignal = init?.signal instanceof AbortSignal ? init.signal : null
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => {
          reject(new DOMException('request aborted', 'AbortError'))
        })
      })
    })

    const request = api.getHoverPreview('/abort-hover.jpg')
    request.promise.catch(() => {
      // Expected abort path.
    })
    await Promise.resolve()
    request.abort?.()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/file?path=%2Fabort-hover.jpg')
    expect(requireAbortSignal(requestSignal).aborted).toBe(true)
    await expect(request.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(fileCache.has('/abort-hover.jpg')).toBe(false)
    expect(thumbCache.has('/abort-hover.jpg')).toBe(false)
  })
})
