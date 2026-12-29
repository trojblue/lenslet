import { describe, expect, it, vi } from 'vitest'
import type { HoverPreviewRequest } from '../../../../api/client'
import {
  HOVER_PREVIEW_CAPTION_HEIGHT_PX,
  HoverPreviewRequestController,
  getHoverPreviewPosition,
  getHoverPreviewSurfaceSize,
} from '../hoverPreview'

function deferredBlob(): HoverPreviewRequest & { resolve: (blob: Blob) => void; reject: (error: unknown) => void } {
  let resolve!: (blob: Blob) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<Blob>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, abort: vi.fn(), resolve, reject }
}

describe('hover preview positioning', () => {
  it('centers the restored large preview surface inside visible viewport bounds', () => {
    const viewport = { left: 20, top: 50, width: 320, height: 240, right: 340, bottom: 290 }
    const surfaceSize = getHoverPreviewSurfaceSize(viewport)
    const pos = getHoverPreviewPosition({
      surfaceSize,
      viewport,
    })

    expect(pos.x).toBeCloseTo(28)
    expect(pos.y).toBeCloseTo(74 - HOVER_PREVIEW_CAPTION_HEIGHT_PX / 2)
    expect(pos.x + surfaceSize.width).toBeLessThanOrEqual(viewport.right - 8)
    expect(pos.y + surfaceSize.height).toBeLessThanOrEqual(viewport.bottom - 8)
  })

  it('reserves 80vw and 80vh for the image and uses the available width on narrow screens', () => {
    const large = getHoverPreviewSurfaceSize({ left: 0, top: 0, width: 1200, height: 900, right: 1200, bottom: 900 })
    const small = getHoverPreviewSurfaceSize({ left: 0, top: 0, width: 180, height: 140, right: 180, bottom: 140 })

    expect(large).toEqual({ width: 960, height: 720 + HOVER_PREVIEW_CAPTION_HEIGHT_PX })
    expect(small).toEqual({ width: 164, height: 124 })
  })
})

describe('HoverPreviewRequestController', () => {
  it('aborts the previous request when a new preview begins', () => {
    const first = deferredBlob()
    const second = deferredBlob()
    const controller = new HoverPreviewRequestController(
      vi.fn()
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second),
      { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() },
      { onReady: vi.fn() },
    )

    controller.begin('/a.jpg')
    controller.begin('/b.jpg')

    expect(first.abort).toHaveBeenCalledTimes(1)
  })

  it('ignores stale responses after a newer request starts', async () => {
    const first = deferredBlob()
    const second = deferredBlob()
    const onReady = vi.fn()
    const controller = new HoverPreviewRequestController(
      vi.fn()
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second),
      {
        createObjectURL: vi.fn((blob: Blob) => `blob:${blob.size}`),
        revokeObjectURL: vi.fn(),
      },
      { onReady },
    )

    controller.begin('/a.jpg')
    controller.begin('/b.jpg')
    first.resolve(new Blob(['stale']))
    await Promise.resolve()
    const blob = new Blob(['fresh'])
    second.resolve(blob)
    await Promise.resolve()

    expect(onReady).toHaveBeenCalledTimes(1)
    expect(onReady).toHaveBeenCalledWith({ path: '/b.jpg', url: 'blob:5', blob })
    expect(onReady.mock.calls[0][0].blob).toBe(blob)
  })

  it('keeps fast replacement output when the previous request resolves late', async () => {
    const first = deferredBlob()
    const second = deferredBlob()
    const onReady = vi.fn()
    const createObjectURL = vi.fn().mockReturnValue('blob:fresh')
    const revokeObjectURL = vi.fn()
    const controller = new HoverPreviewRequestController(
      vi.fn()
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second),
      { createObjectURL, revokeObjectURL },
      { onReady },
    )

    controller.begin('/a.jpg')
    controller.begin('/b.jpg')
    const blob = new Blob(['fresh'])
    second.resolve(blob)
    await Promise.resolve()
    first.resolve(new Blob(['stale-delayed']))
    await Promise.resolve()

    expect(first.abort).toHaveBeenCalledTimes(1)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(onReady).toHaveBeenCalledWith({ path: '/b.jpg', url: 'blob:fresh', blob })
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it('aborts and ignores the current request when cleared before it resolves', async () => {
    const first = deferredBlob()
    const createObjectURL = vi.fn()
    const onReady = vi.fn()
    const controller = new HoverPreviewRequestController(
      vi.fn().mockReturnValueOnce(first),
      { createObjectURL, revokeObjectURL: vi.fn() },
      { onReady },
    )

    controller.begin('/a.jpg')
    controller.clear()
    first.resolve(new Blob(['late']))
    await Promise.resolve()

    expect(first.abort).toHaveBeenCalledTimes(1)
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
  })

  it('revokes object URLs when replacing or clearing previews', async () => {
    const first = deferredBlob()
    const second = deferredBlob()
    const revokeObjectURL = vi.fn()
    const controller = new HoverPreviewRequestController(
      vi.fn()
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second),
      {
        createObjectURL: vi.fn()
          .mockReturnValueOnce('blob:first')
          .mockReturnValueOnce('blob:second'),
        revokeObjectURL,
      },
      { onReady: vi.fn() },
    )

    controller.begin('/a.jpg')
    first.resolve(new Blob(['a']))
    await Promise.resolve()
    controller.begin('/b.jpg')
    second.resolve(new Blob(['b']))
    await Promise.resolve()
    controller.clear()

    expect(revokeObjectURL).toHaveBeenNthCalledWith(1, 'blob:first')
    expect(revokeObjectURL).toHaveBeenNthCalledWith(2, 'blob:second')
  })

  it('offers only the current hover after a column change with the same filename', async () => {
    const first = { ...deferredBlob(), claimForViewer: vi.fn() }
    const next = { ...deferredBlob(), claimForViewer: vi.fn() }
    const controller = new HoverPreviewRequestController(
      vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(next),
      { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() },
      { onReady: vi.fn() },
    )
    controller.begin('/photo.jpg')
    first.resolve(new Blob(['old']))
    await first.promise
    controller.clear()
    controller.claimForViewer()
    controller.begin('/photo.jpg')
    controller.claimForViewer()
    expect(first.claimForViewer).not.toHaveBeenCalled()
    expect(next.claimForViewer).toHaveBeenCalledTimes(1)
  })

  it('reports active backend preview failures with typed media errors', async () => {
    const first = deferredBlob()
    const onError = vi.fn()
    const controller = new HoverPreviewRequestController(
      vi.fn().mockReturnValueOnce(first),
      { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() },
      { onReady: vi.fn(), onError },
    )

    controller.begin('/missing.jpg')
    first.reject(new Error('remote source timed out'))
    await Promise.resolve()
    await Promise.resolve()

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0]).toMatchObject({
      path: '/missing.jpg',
      error: {
        message: 'remote source timed out',
        retryable: true,
      },
    })
  })

  it('does not report errors from cleared hover preview requests', async () => {
    const first = deferredBlob()
    const onError = vi.fn()
    const controller = new HoverPreviewRequestController(
      vi.fn().mockReturnValueOnce(first),
      { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() },
      { onReady: vi.fn(), onError },
    )

    controller.begin('/old.jpg')
    controller.clear()
    first.reject(new Error('cancelled'))
    await Promise.resolve()
    await Promise.resolve()

    expect(onError).not.toHaveBeenCalled()
  })
})
