import { describe, expect, it } from 'vitest'
import {
  captureNormalizedImageCenter,
  clampImageScale,
  clampImageTransform,
  computeImagePanSlack,
  fitImageToContainer,
  imageTransformStyle,
  panImageTransform,
  restoreImageTransformForCenter,
  viewerZoom,
  zoomedToActualSize,
  zoomImageTransformAroundPoint,
} from '../imageTransform'

describe('image transform math', () => {
  it('fits wide, tall, and square images inside the container without upscaling', () => {
    expect(fitImageToContainer({ width: 800, height: 600 }, { width: 1600, height: 400 })).toMatchObject({
      base: 0.5,
      tx: 0,
      ty: 200,
    })
    expect(fitImageToContainer({ width: 800, height: 600 }, { width: 200, height: 1200 })).toMatchObject({
      base: 0.5,
      tx: 350,
      ty: 0,
    })
    expect(fitImageToContainer({ width: 800, height: 600 }, { width: 300, height: 300 })).toMatchObject({
      base: 1,
      tx: 250,
      ty: 150,
    })
  })

  it('clamps scale and offsets so the rendered image cannot leave blank space while zoomed', () => {
    expect(clampImageScale(100, 1)).toBe(8)
    expect(clampImageScale(0.001, 1)).toBe(0.05)

    const transform = clampImageTransform(
      { width: 500, height: 400 },
      { width: 1000, height: 800 },
      { base: 1, scale: 1, tx: 120, ty: -900 },
    )

    expect(transform.tx).toBe(0)
    expect(transform.ty).toBe(-400)
  })

  it('reaches actual size for a large original in a narrow stage and keeps it while panning', () => {
    const container = { width: 390, height: 796 }
    const image = { width: 4096, height: 2048 }
    const fit = fitImageToContainer(container, image)
    expect(viewerZoom(fit.base, fit.scale).max).toBe(100)
    const transform = zoomImageTransformAroundPoint({
      container, image, transform: fit, point: { x: 195, y: 398 }, nextScale: 20,
    })
    expect(transform.scale * transform.base).toBe(1)
    expect(panImageTransform({ container, image, transform, dx: 1, dy: -1 })).toEqual({
      ...transform, tx: transform.tx + 1, ty: transform.ty - 1,
    })
  })

  it('recognizes a return to original resolution without mistaking a rounded 100% or fit for it', () => {
    const fit = fitImageToContainer({ width: 640, height: 372 }, { width: 6144, height: 192 })
    expect(zoomedToActualSize({ ...fit, scale: (1 / fit.base / 1.2) * 1.2 })).toBe(true)
    expect(zoomedToActualSize({ ...fit, scale: 0.999 / fit.base })).toBe(false)
    expect(zoomedToActualSize({ ...fit, base: 1 })).toBe(false)
  })

  it('aligns the painted origin when the image maps to CSS or device pixels', () => {
    const transform = { base: 0.5, scale: 2, tx: 10.5, ty: 12.25 }
    expect(imageTransformStyle(transform, 1)).toBe('translate(11px, 12px) scale(1)')
    expect(imageTransformStyle(transform, 2)).toBe('translate(10.5px, 12.5px) scale(1)')
    expect(imageTransformStyle({ ...transform, scale: 1 }, 2)).toBe('translate(10.5px, 12.5px) scale(0.5)')
    expect(imageTransformStyle({ ...transform, scale: 1.5 }, 1)).toBe('translate(10.5px, 12.25px) scale(0.75)')
  })

  it('keeps strict clamping as the default for centered and zoomed images', () => {
    expect(clampImageTransform(
      { width: 500, height: 400 },
      { width: 100, height: 100 },
      { base: 1, scale: 1, tx: 260, ty: 10 },
    )).toMatchObject({ tx: 200, ty: 150 })

    expect(panImageTransform({
      container: { width: 500, height: 400 },
      image: { width: 1000, height: 800 },
      transform: { base: 1, scale: 1, tx: 0, ty: 0 },
      dx: 160,
      dy: -900,
    })).toMatchObject({ tx: 0, ty: -400 })
  })

  it('allows bounded slack when the rendered image matches the container', () => {
    const next = clampImageTransform(
      { width: 500, height: 400 },
      { width: 500, height: 400 },
      { base: 1, scale: 1, tx: 120, ty: -120 },
      { panSlack: 'always' },
    )

    expect(computeImagePanSlack(500, 500)).toBe(50)
    expect(next.tx).toBe(50)
    expect(next.ty).toBe(-48)
  })

  it('allows bounded slack when the rendered image is smaller than the container', () => {
    const next = clampImageTransform(
      { width: 500, height: 400 },
      { width: 100, height: 100 },
      { base: 1, scale: 1, tx: 260, ty: 110 },
      { panSlack: 'always' },
    )

    expect(computeImagePanSlack(500, 100)).toBe(25)
    expect(next.tx).toBe(225)
    expect(next.ty).toBe(125)
  })

  it('allows bounded slack beyond strict zoomed-image edges', () => {
    const right = clampImageTransform(
      { width: 500, height: 400 },
      { width: 1000, height: 800 },
      { base: 1, scale: 1, tx: 90, ty: 80 },
      { panSlack: 'always' },
    )
    const left = clampImageTransform(
      { width: 500, height: 400 },
      { width: 1000, height: 800 },
      { base: 1, scale: 1, tx: -590, ty: -480 },
      { panSlack: 'always' },
    )

    expect(computeImagePanSlack(500, 1000)).toBe(50)
    expect(right.tx).toBe(50)
    expect(right.ty).toBe(48)
    expect(left.tx).toBe(-550)
    expect(left.ty).toBe(-448)
  })

  it('zooms around the pointer while preserving the pointed image pixel', () => {
    const current = { base: 0.5, scale: 1, tx: 0, ty: 100 }
    const next = zoomImageTransformAroundPoint({
      container: { width: 800, height: 600 },
      image: { width: 1600, height: 800 },
      transform: current,
      point: { x: 300, y: 250 },
      nextScale: 2,
    })

    expect(next.scale).toBe(2)
    expect((300 - next.tx) / (current.base * next.scale)).toBeCloseTo(
      (300 - current.tx) / (current.base * current.scale),
    )
    expect((250 - next.ty) / (current.base * next.scale)).toBeCloseTo(
      (250 - current.ty) / (current.base * current.scale),
    )
  })

  it('captures and restores normalized center across container resize', () => {
    const image = { width: 1600, height: 900 }
    const beforeContainer = { width: 1000, height: 700 }
    const before = {
      ...fitImageToContainer(beforeContainer, image),
      scale: 2,
      tx: -300,
      ty: -120,
    }
    const center = captureNormalizedImageCenter({
      container: beforeContainer,
      image,
      transform: before,
    })
    const after = restoreImageTransformForCenter({
      container: { width: 640, height: 420 },
      image,
      center,
      scale: before.scale,
    })
    const restoredCenter = captureNormalizedImageCenter({
      container: { width: 640, height: 420 },
      image,
      transform: after,
    })

    expect(restoredCenter.x).toBeCloseTo(center.x, 4)
    expect(restoredCenter.y).toBeCloseTo(center.y, 4)
  })

  it('preserves compared-image centers independently when aspect ratios differ', () => {
    const container = { width: 900, height: 600 }
    const nextContainer = { width: 520, height: 360 }
    const wideImage = { width: 1800, height: 600 }
    const tallImage = { width: 500, height: 1400 }
    const wide = { ...fitImageToContainer(container, wideImage), scale: 2, tx: -260, ty: 0 }
    const tall = { ...fitImageToContainer(container, tallImage), scale: 2, tx: 180, ty: -460 }
    const wideCenter = captureNormalizedImageCenter({ container, image: wideImage, transform: wide })
    const tallCenter = captureNormalizedImageCenter({ container, image: tallImage, transform: tall })

    const nextWide = restoreImageTransformForCenter({
      container: nextContainer,
      image: wideImage,
      center: wideCenter,
      scale: 2,
    })
    const nextTall = restoreImageTransformForCenter({
      container: nextContainer,
      image: tallImage,
      center: tallCenter,
      scale: 2,
    })

    expect(captureNormalizedImageCenter({
      container: nextContainer,
      image: wideImage,
      transform: nextWide,
    }).x).toBeCloseTo(wideCenter.x, 4)
    expect(captureNormalizedImageCenter({
      container: nextContainer,
      image: tallImage,
      transform: nextTall,
    }).y).toBeCloseTo(tallCenter.y, 4)
  })

  it('restores centers with optional pan slack for resize-sensitive viewer images', () => {
    const strictWide = restoreImageTransformForCenter({
      container: { width: 500, height: 400 },
      image: { width: 1000, height: 400 },
      center: { x: 0, y: 0.5 },
      scale: 1,
    })
    const slackWide = restoreImageTransformForCenter({
      container: { width: 500, height: 400 },
      image: { width: 1000, height: 400 },
      center: { x: 0, y: 0.5 },
      scale: 1,
      clampOptions: { panSlack: 'always' },
    })
    const slackTall = restoreImageTransformForCenter({
      container: { width: 500, height: 400 },
      image: { width: 250, height: 1200 },
      center: { x: 0.5, y: 0 },
      scale: 1,
      clampOptions: { panSlack: 'always' },
    })
    const slackSmall = restoreImageTransformForCenter({
      container: { width: 500, height: 400 },
      image: { width: 120, height: 120 },
      center: { x: 1, y: 1 },
      scale: 1,
      clampOptions: { panSlack: 'always' },
    })

    expect(strictWide.tx).toBe(0)
    expect(slackWide.tx).toBe(50)
    expect(slackTall.ty).toBe(48)
    expect(slackSmall.tx).toBe(160)
    expect(slackSmall.ty).toBe(110)
  })
})
