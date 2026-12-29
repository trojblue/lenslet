import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../../api/client'
import { fileCache, previewCache } from '../../../lib/blobCache'
import { mediaErrorSummary } from '../../../lib/mediaResourceState'
import { discardFailedImage } from '../useDisplayImage'

describe('display image decode failures', () => {
  afterEach(() => {
    fileCache.clear()
    previewCache.clear()
    vi.restoreAllMocks()
  })

  it('retires a broken upgrade for both preview sizes and protects a shared replacement', async () => {
    const read = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('compact'))
      .mockResolvedValueOnce(new Response('broken'))
      .mockResolvedValueOnce(new Response('replacement'))
    const path = '/large.jpg'
    await api.getPreview(path, undefined, 'compact')
    const failed = await api.getPreview(path)
    expect(await api.getHoverPreview(path, 'compact').promise).toBe(failed)
    const error = discardFailedImage(path, failed, true)
    expect(error.retryable).toBe(true)
    expect(mediaErrorSummary(error)).toBe('The preview may be incomplete.')
    expect(read).toHaveBeenCalledTimes(2)

    const replacement = await api.getHoverPreview(path, 'compact').promise
    expect(await replacement.text()).toBe('replacement')
    discardFailedImage(path, failed, true)
    expect(await api.getPreview(path, undefined, 'compact')).toBe(replacement)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('retires an undecodable original without offering Retry or disturbing the preview', () => {
    const path = '/photo.jpg'
    const original = new Blob(['original'])
    const preview = new Blob(['preview'])
    fileCache.set(path, original)
    previewCache.set(path, preview)
    expect(discardFailedImage(path, original, false).retryable).toBe(false)
    expect(fileCache.has(path)).toBe(false)
    expect(previewCache.get(path)).toBe(preview)
  })
})
