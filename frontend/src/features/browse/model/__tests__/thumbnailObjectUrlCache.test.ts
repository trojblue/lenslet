import { describe, expect, it, vi } from 'vitest'
import { fetchBlob } from '../../../../lib/fetcher'
import { ThumbnailObjectUrlCache } from '../thumbnailObjectUrlCache'

function createCache(maxEntries = 2, maxBytes = 10) {
  let sequence = 0
  const revokeObjectURL = vi.fn()
  const cache = new ThumbnailObjectUrlCache(
    { maxEntries, maxBytes },
    {
      createObjectURL: () => `blob:test-${sequence += 1}`,
      revokeObjectURL,
    },
  )
  return { cache, revokeObjectURL }
}

describe('ThumbnailObjectUrlCache', () => {
  const invalid = { category: 'decode', status: 422, retryable: false, message: 'Invalid image' } as const

  it('keeps display dimensions with the exact blob through refresh, reuse and replacement', async () => {
    const { cache } = createCache()
    let dimensions = '1000x820'
    const fetch = vi.fn(async () => new Response('jpg', { headers: { 'X-Lenslet-Image-Dimensions': dimensions } }))
    vi.stubGlobal('fetch', fetch)
    try {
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
    } finally {
      vi.unstubAllGlobals()
    }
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
