import { describe, expect, it } from 'vitest'
import {
  type Point,
  type Size,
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
  const stage = { width: 500, height: 400 }

  it.each([
    [{ width: 1600, height: 400 }, { base: 0.5, tx: 0, ty: 200 }],
    [{ width: 200, height: 1200 }, { base: 0.5, tx: 350, ty: 0 }],
    [{ width: 300, height: 300 }, { base: 1, tx: 250, ty: 150 }],
  ])('fits %j inside the container without upscaling', (image, expected) => {
    expect(fitImageToContainer({ width: 800, height: 600 }, image)).toMatchObject(expected)
  })

  it('clamps scale and offsets so the rendered image cannot leave blank space while zoomed', () => {
    expect(clampImageScale(100, 1)).toBe(8)
    expect(clampImageScale(0.001, 1)).toBe(0.05)

    const transform = clampImageTransform(
      stage,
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
      stage,
      { width: 100, height: 100 },
      { base: 1, scale: 1, tx: 260, ty: 10 },
    )).toMatchObject({ tx: 200, ty: 150 })

    expect(panImageTransform({
      container: stage,
      image: { width: 1000, height: 800 },
      transform: { base: 1, scale: 1, tx: 0, ty: 0 },
      dx: 160,
      dy: -900,
    })).toMatchObject({ tx: 0, ty: -400 })
  })

  it.each([
    { image: { width: 500, height: 400 }, tx: 120, ty: -120, slack: 50, x: 50, y: -48 },
    { image: { width: 100, height: 100 }, tx: 260, ty: 110, slack: 25, x: 225, y: 125 },
    { image: { width: 1000, height: 800 }, tx: 90, ty: 80, slack: 50, x: 50, y: 48 },
    { image: { width: 1000, height: 800 }, tx: -590, ty: -480, slack: 50, x: -550, y: -448 },
  ])('bounds pan slack on $image at ($tx, $ty)', ({ image, tx, ty, slack, x, y }) => {
    const transform = { base: 1, scale: 1, tx, ty }
    const next = clampImageTransform(stage, image, transform, { panSlack: 'always' })

    expect(computeImagePanSlack(stage.width, image.width)).toBe(slack)
    expect(next.tx).toBe(x)
    expect(next.ty).toBe(y)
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
    const container = { width: 1000, height: 700 }
    const target = { container: { width: 640, height: 420 }, image }
    const before = { ...fitImageToContainer(container, image), scale: 2, tx: -300, ty: -120 }
    const center = captureNormalizedImageCenter({ container, image, transform: before })
    const after = restoreImageTransformForCenter({ ...target, center, scale: before.scale })
    const restoredCenter = captureNormalizedImageCenter({ ...target, transform: after })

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

    const restore = (image: Size, center: Point) => restoreImageTransformForCenter({
      container: nextContainer,
      image,
      center,
      scale: 2,
    })
    const nextWide = restore(wideImage, wideCenter)
    const nextTall = restore(tallImage, tallCenter)
    const restoredWide = captureNormalizedImageCenter({
      container: nextContainer,
      image: wideImage,
      transform: nextWide,
    })
    const restoredTall = captureNormalizedImageCenter({
      container: nextContainer,
      image: tallImage,
      transform: nextTall,
    })
    expect(restoredWide.x).toBeCloseTo(wideCenter.x, 4)
    expect(restoredTall.y).toBeCloseTo(tallCenter.y, 4)
  })

  it('restores centers with optional pan slack for resize-sensitive viewer images', () => {
    const wide = { image: { width: 1000, height: 400 }, center: { x: 0, y: 0.5 } }
    const strictWide = restoreImageTransformForCenter({ ...wide, container: stage, scale: 1 })
    const withSlack = (image: Size, center: Point) => restoreImageTransformForCenter({
      container: stage,
      image,
      center,
      scale: 1,
      clampOptions: { panSlack: 'always' },
    })
    const slackWide = withSlack(wide.image, wide.center)
    const slackTall = withSlack({ width: 250, height: 1200 }, { x: 0.5, y: 0 })
    const slackSmall = withSlack({ width: 120, height: 120 }, { x: 1, y: 1 })

    expect(strictWide.tx).toBe(0)
    expect(slackWide.tx).toBe(50)
    expect(slackTall.ty).toBe(48)
    expect(slackSmall.tx).toBe(160)
    expect(slackSmall.ty).toBe(110)
  })
})
