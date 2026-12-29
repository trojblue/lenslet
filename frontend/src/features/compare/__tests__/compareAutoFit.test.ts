import { describe, expect, it } from 'vitest'
import { buildComparePairKey, compareImageSize, comparePanBounds } from '../compareAutoFit'
import { fitImageToContainer, restoreImageTransformForCenter } from '../../../lib/imageTransform'
import { transformForGesture } from '../../../shared/hooks/useImageGestures'

describe('compare image geometry', () => {
  it('builds no pair key until both paths are present', () => {
    expect(buildComparePairKey('/a.png', null)).toBeNull()
    expect(buildComparePairKey(null, '/b.png')).toBeNull()
    expect(buildComparePairKey('/a.png', '/b.png')).toBe('/a.png\u0000/b.png')
  })

  it('keeps a preview and its full image centered on identical coordinates', () => {
    const stage = { width: 722, height: 651 }
    const original = { width: 1000, height: 820 }
    const thumbnail = { width: 312, height: 256 }
    const preview = compareImageSize('thumbnail', thumbnail, original)
    const full = compareImageSize('full', original, thumbnail)
    expect(fitImageToContainer(stage, preview)).toEqual(fitImageToContainer(stage, full))
    expect(fitImageToContainer(stage, full).base).toBe(0.722)
  })

  it('matches displayed orientation even when the table stores raw dimensions', () => {
    const raw = { width: 650, height: 900 }
    const preview = { width: 354, height: 256 }
    expect(compareImageSize('thumbnail', preview, raw)).toEqual({ width: 900, height: 650 })
    expect(compareImageSize('full', raw, preview)).toEqual(raw)
  })

  it('keeps the preview undistorted if dimensions are absent, too small or have the wrong aspect', () => {
    const preview = { width: 320, height: 200 }
    expect(compareImageSize('thumbnail', preview, { width: 0, height: 0 })).toEqual(preview)
    expect(compareImageSize('thumbnail', preview, { width: 160, height: 100 })).toEqual(preview)
    expect(compareImageSize('thumbnail', preview, { width: 1000, height: 440 })).toEqual(preview)
    expect(compareImageSize('full', preview)).toEqual(preview)
  })

  it('brings both sides to center continuously for small wheel movements near fit', () => {
    const container = { width: 640, height: 372 }
    const images = [{ width: 900, height: 650 }, { width: 1000, height: 820 }]
    const [a, b] = images.map(image => fitImageToContainer(container, image))
    const bounds = comparePanBounds({ a, b })
    const factor = 1.2 ** (2 / 120)
    const origin = { x: 320, y: 186 }
    for (const [index, fit] of [a, b].entries()) {
      const image = images[index]
      const near = transformForGesture(fit, image, {
        container, origin, point: { x: 238, y: 241 }, factor,
      }, bounds)
      expect(Math.abs(near.tx - fit.tx)).toBeLessThan(2)
      expect(Math.abs(near.ty - fit.ty)).toBeLessThan(2)
      const back = transformForGesture(near, image, { container, origin, point: origin, factor: 1 / factor }, bounds)
      expect(back).toEqual(fit)
    }
  })

  it('keeps a zoomed image on the same row when panning horizontally after rotation', () => {
    const container = { width: 390, height: 797 }
    const image = { width: 900, height: 650 }
    const center = { x: 0.5, y: 0.72 }
    const scale = 2.49
    const fit = fitImageToContainer(container, image)
    const clampOptions = comparePanBounds({ a: fit, b: fit })
    const rotated = restoreImageTransformForCenter({
      container, image, center, scale, clampOptions,
    })
    const next = transformForGesture(rotated, image, {
      container, origin: { x: 0, y: 0 }, point: { x: 39, y: 0 }, factor: 1,
    }, clampOptions)
    expect(rotated.ty).toBeLessThan(0)
    expect(next.ty).toBe(rotated.ty)
    expect(next.tx).toBeCloseTo(rotated.tx + 39)
    expect(restoreImageTransformForCenter({
      container, image, center, scale: 1, clampOptions,
    })).toEqual(fit)
  })
})
