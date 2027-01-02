import { afterEach, describe, expect, it, vi } from 'vitest'
import { BlobLRUCache, previewCache } from '../../../../lib/blobCache'
import { fetchBlob } from '../../../../lib/fetcher'
import { ThumbnailObjectUrlCache } from '../thumbnailObjectUrlCache'

afterEach(() => {
  previewCache.clear()
  vi.unstubAllGlobals()
})

function createCache(maxEntries = 2, maxBytes = 10) {
  let sequence = 0
  const revokeObjectURL = vi.fn()
  const blobs = new BlobLRUCache(maxBytes)
  const cache = new ThumbnailObjectUrlCache(
    { maxEntries, maxBytes },
    {
      createObjectURL: () => `blob:test-${sequence += 1}`,
      revokeObjectURL,
    },
    blobs,
  )
  return { cache, blobs, revokeObjectURL }
}

function decodedImage(src: string) {
  return {
    src, currentSrc: src, complete: true, naturalWidth: 128, dataset: { thumbnailReveal: 'decoded' },
  } as unknown as HTMLImageElement
}

describe('ThumbnailObjectUrlCache', () => {
  const invalid = { category: 'decode', status: 422, retryable: false, message: 'Invalid image' } as const

  it('shares a viewed preview only while needed, leaving real thumbnail bytes and replacements alone', async () => {
    const { cache, blobs, revokeObjectURL } = createCache()
    const path = '/remote.jpg'
    const blob = new Blob(['view'])
    previewCache.set(path, blob)
    expect(cache.acquireExisting(path)).toBeNull()
    cache.offerPreview({ blob, pixels: 1280 * 720 })
    const inspector = cache.acquireExisting(path)!
    const grid = cache.acquireExisting(path)!
    expect(grid.url).toBe(inspector.url)
    expect(grid.borrowed).toBe(true)
    expect(blobs.has(path)).toBe(false)
    inspector.release()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    grid.release()
    await Promise.resolve()
    expect(cache.peekUrl(path)).toBeNull()
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(grid.url)

    const returned = cache.acquireExisting(path)!
    const next = new Blob(['new'])
    previewCache.set(path, next)
    cache.discard(path, returned.url)
    returned.release()
    expect(previewCache.get(path)).toBe(next)
    expect(cache.acquireExisting(path)).toBeNull()
    cache.offerPreview({ blob: next, pixels: 1024 })
    const thumb = new Blob(['thumb'])
    const pending = blobs.getOrFetch(path, () => Promise.resolve(thumb))
    expect(cache.acquireExisting(path)).toBeNull()
    await pending
    expect(cache.acquireExisting(path)).toBeNull()
    expect(blobs.get(path)).toBe(thumb)
  })

  it('bounds live decoded previews through invalidation and falls back after failed decode', () => {
    const { cache } = createCache()
    for (const path of ['/one', '/two', '/three']) {
      const blob = new Blob(['p'])
      previewCache.set(path, blob)
      cache.offerPreview({ blob, pixels: 2048 * 2048 })
    }
    const one = cache.acquireExisting('/one')!
    const two = cache.acquireExisting('/two')!
    cache.evictPrefix('/one')
    expect(cache.acquireExisting('/three')).toBeNull()
    one.release()
    const three = cache.acquireExisting('/three')!
    cache.discard('/three', three.url)
    expect(previewCache.has('/three')).toBe(false)
    expect(cache.acquireExisting('/three')).toBeNull()
    two.release()
    three.release()
  })

  it('discards damaged bytes for retry while another consumer still holds the URL', () => {
    const { cache, blobs, revokeObjectURL } = createCache()
    const key = '/broken.jpg'
    const damaged = new Blob(['bad'])
    blobs.set(key, damaged)
    const row = cache.acquire(key, damaged)
    const inspector = cache.acquireExisting(key)!
    cache.discard(key, row.url)
    row.release()
    expect(blobs.has(key)).toBe(false)
    expect(cache.peekFailure(key)).toBeNull()
    expect(cache.acquireExisting(key)).toBeNull()
    expect(revokeObjectURL).not.toHaveBeenCalled()

    const repaired = new Blob(['ok'])
    blobs.set(key, repaired)
    const fresh = cache.acquire(key, repaired)
    cache.discard(key, inspector.url)
    inspector.release()
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(inspector.url)
    expect(cache.peekUrl(key)).toBe(fresh.url)
    expect(blobs.get(key)).toBe(repaired)
    fresh.release()
  })

  it('preserves a newer transfer even before the new URL is installed', () => {
    const { cache, blobs } = createCache()
    const key = '/refresh.jpg'
    const row = cache.acquire(key, new Blob(['old']))
    const repaired = new Blob(['new'])
    blobs.set(key, repaired)
    cache.discard(key, row.url)
    expect(cache.peekUrl(key)).toBeNull()
    expect(blobs.get(key)).toBe(repaired)
    row.release()
  })

  it('keeps the compact URL when only the standard response is broken', async () => {
    const { cache, blobs, revokeObjectURL } = createCache()
    const key = '/small.jpg'
    vi.stubGlobal('fetch', async () => new Response('webp', { headers: { 'x-lenslet-thumbnail': 'compact' } }))
    vi.stubGlobal('Image', class {
      async decode() { throw new Error('Incomplete image') }
    })
    const row = cache.acquire(key, await fetchBlob('/thumb').promise)
    const damaged = new Blob(['bad'])
    blobs.set(key, damaged)
    await cache.enlarge(key, row.url, damaged, new AbortController().signal)
    expect(blobs.has(key)).toBe(false)
    expect(cache.peekUrl(key)).toBe(row.url)
    expect(cache.canEnlarge(key, row.url)).toBe(true)
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:test-2')
    row.release()
  })

  it('keeps display dimensions with the exact blob through refresh, reuse and replacement', async () => {
    const { cache } = createCache()
    let dimensions = '1000x820'
    const fetch = vi.fn(async () => new Response('jpg', { headers: { 'X-Lenslet-Image-Dimensions': dimensions } }))
    vi.stubGlobal('fetch', fetch)
    const path = '/folder/frame.jpg'
    const old = cache.acquire(path, await fetchBlob('/thumb').promise)
    expect(cache.peekDimensions(path, old.url)).toEqual({ width: 1000, height: 820 })
    cache.evictPrefix('/folder')
    expect(cache.peekDimensions(path)).toBeUndefined()
    dimensions = '630x912'
    const next = cache.acquire(path, await fetchBlob('/thumb').promise)
    expect(cache.peekDimensions(path, old.url)).toBeUndefined()
    old.release()
    next.release()
    expect(cache.peekDimensions(path)).toEqual({ width: 630, height: 912 })
    expect(fetch).toHaveBeenCalledTimes(2)
    cache.clear()
    expect(cache.peekDimensions(path)).toBeUndefined()

    for (dimensions of ['0x100', '2x', '-1x2', '2.5x3', '30x20px']) {
      cache.acquire(path, await fetchBlob('/thumb').promise).release()
      expect(cache.peekDimensions(path)).toBeUndefined()
    }
  })

  it('never moves an image out of a live cell or across a refresh', () => {
    const { cache } = createCache()
    const path = '/photo.jpg'
    const first = cache.acquire(path, new Blob(['a']))
    const image = decodedImage(first.url)
    cache.rememberDecoded(path, image)
    Object.assign(image, { parentNode: {} })
    expect(cache.peekDecoded(path)).toBeUndefined()
    Object.assign(image, { parentNode: null })
    expect(cache.peekDecoded(path)).toBe(image)
    image.src = 'blob:other'
    expect(cache.peekDecoded(path)).toBeUndefined()
    image.src = first.url
    const next = cache.acquire(path, new Blob(['b']))
    cache.rememberDecoded(path, image)
    expect(cache.peekDecoded(path)).toBeUndefined()
    first.release()
    next.release()
  })

  it('keeps no-store thumbnails only while a row or the Inspector still needs them', async () => {
    const { cache, revokeObjectURL } = createCache()
    const path = '/restricted.jpg'
    vi.stubGlobal('fetch', async () => new Response('jpg', { headers: { 'Cache-Control': 'no-store' } }))
    const row = cache.acquire(path, await fetchBlob('/thumb').promise)
    expect(cache.isNoStore(path)).toBe(true)
    cache.rememberDecoded(path, decodedImage(row.url))
    expect(cache.peekDecoded(path)).toBeUndefined()
    row.release()
    const inspector = cache.acquireExisting(path)
    await Promise.resolve()
    expect(inspector?.url).toBe(row.url)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    inspector?.release()
    await Promise.resolve()
    expect(cache.peekUrl(path)).toBeNull()
    expect(revokeObjectURL).toHaveBeenCalledWith(row.url)
  })

  it('retains terminal failures within the same bound without blocking a retryable request', () => {
    const { cache, revokeObjectURL } = createCache(1)
    cache.recordFailure('/busy.jpg', { ...invalid, category: 'read', status: 503, retryable: true })
    expect(cache.peekFailure('/busy.jpg')).toBeNull()
    cache.recordFailure('/a.jpg', invalid)
    expect(cache.peekFailure('/a.jpg')).toBe(invalid)
    expect(cache.peekUrl('/a.jpg')).toBeNull()
    expect(cache.acquireExisting('/a.jpg')).toBeNull()

    cache.recordFailure('/b.jpg', invalid)
    expect(cache.getSize()).toBe(1)
    expect(cache.peekFailure('/a.jpg')).toBeNull()
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it('lets failed peers adopt a terminal retry result once', () => {
    const { cache, blobs } = createCache()
    const key = '/broken.jpg'
    const settled = vi.fn(() => cache.peekFailure(key))
    const stop = blobs.onAvailable(key, settled)
    cache.recordFailure(key, { ...invalid, status: 503, retryable: true })
    expect(settled).not.toHaveBeenCalled()
    cache.recordFailure(key, invalid)
    cache.recordFailure(key, invalid)
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled).toHaveReturnedWith(invalid)
    stop()
  })

  it('retires failures on subtree refresh, source change or a successful replacement', () => {
    const { cache } = createCache()
    cache.recordFailure('/folder/a.jpg', invalid)
    cache.recordFailure('/other/b.jpg', invalid)
    cache.evictPrefix('/folder')
    expect(cache.peekFailure('/folder/a.jpg')).toBeNull()
    expect(cache.peekFailure('/other/b.jpg')).toBe(invalid)

    const fresh = cache.acquire('/other/b.jpg', new Blob(['ok']))
    cache.recordFailure('/other/b.jpg', invalid)
    expect(cache.peekFailure('/other/b.jpg')).toBeNull()
    expect(cache.peekUrl('/other/b.jpg')).toBe(fresh.url)
    fresh.release()
    cache.recordFailure('/folder/a.jpg', invalid)
    cache.clear()
    expect(cache.peekFailure('/folder/a.jpg')).toBeNull()
  })

  it('reuses one URL across zero-ref remounts', () => {
    const { cache, revokeObjectURL } = createCache()
    const blob = new Blob(['abc'])
    const first = cache.acquire('/a.jpg', blob)
    const url = first.url
    first.release()

    const second = cache.acquireExisting('/a.jpg')
    expect(second?.url).toBe(url)
    second?.release()
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it('never evicts active entries and trims temporary overflow after release', () => {
    const { cache, revokeObjectURL } = createCache(1, 3)
    const active = cache.acquire('/a.jpg', new Blob(['aaa']))
    const overflow = cache.acquire('/b.jpg', new Blob(['bbb']))

    expect(cache.getSize()).toBe(2)
    overflow.release()
    expect(cache.getSize()).toBe(1)
    const reacquired = cache.acquireExisting('/a.jpg')
    expect(reacquired?.url).toBe(active.url)
    reacquired?.release()
    expect(revokeObjectURL).toHaveBeenCalledWith(overflow.url)
    active.release()
  })

  it('defers invalidation revocation until the last lease releases', () => {
    const { cache, revokeObjectURL } = createCache()
    const lease = cache.acquire('/folder/a.jpg', new Blob(['a']))
    cache.evictPrefix('/folder')

    expect(cache.acquireExisting('/folder/a.jpg')).toBeNull()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    lease.release()
    lease.release()
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
  })

  it('replaces a key with a new URL', () => {
    const { cache, revokeObjectURL } = createCache()
    const first = cache.acquire('/a.jpg', new Blob(['a']))
    first.release()
    const second = cache.acquire('/a.jpg', new Blob(['b']))

    expect(second.url).not.toBe(first.url)
    expect(revokeObjectURL).toHaveBeenCalledWith(first.url)
    second.release()
  })
})
