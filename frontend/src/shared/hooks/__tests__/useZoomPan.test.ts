import { describe, expect, it } from 'vitest'
import {
  didImagePanMove,
  imageKeyAction,
  shouldSuppressImageClickAfterInteraction,
  transformForGesture,
  wheelZoomSteps,
} from '../useImageGestures'

describe('useZoomPan interaction guards', () => {
  it('zooms by the wheel distance across event sizes and browser units', () => {
    const steps = (deltaY: number, deltaMode = 0) => wheelZoomSteps({ deltaMode, deltaY })
    expect(steps(-1) * 12).toBeCloseTo(steps(-12))
    expect(steps(-120)).toBe(1)
    expect(steps(3, 1)).toBe(-1)
    expect(steps(-1, 2)).toBe(1)
    expect(steps(620)).toBe(-1)
  })

  it('uses the typed zoom character and leaves navigation, ratings and browser shortcuts alone', () => {
    const key = { key: '+', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false }
    expect(imageKeyAction(key)).toEqual({ zoom: 1 })
    expect(imageKeyAction({ ...key, key: '=' })).toEqual({ zoom: 1 })
    expect(imageKeyAction({ ...key, key: '−' })).toEqual({ zoom: -1 })
    expect(imageKeyAction({ ...key, key: 'z' })).toEqual({ zoom: 'actual' })
    expect(imageKeyAction({ ...key, key: 'ArrowRight', shiftKey: true })).toEqual({ x: -1, y: 0 })
    for (const other of ['d', 'a', '0', '1', 'ArrowRight', 'ArrowLeft', 'é', '変換']) {
      expect(imageKeyAction({ ...key, key: other })).toBeNull()
    }
    for (const modifier of ['ctrlKey', 'altKey', 'metaKey', 'isComposing']) {
      expect(imageKeyAction({ ...key, [modifier]: true })).toBeNull()
      expect(imageKeyAction({ ...key, key: 'z', [modifier]: true })).toBeNull()
    }
  })

  it('keeps the image point between both fingers while a pinch moves inward from the edge', () => {
    const image = { width: 400, height: 400 }
    const next = transformForGesture(
      { base: 1, scale: 2, tx: -400, ty: -200 }, image,
      { container: image, origin: { x: 50, y: 200 }, point: { x: 145, y: 200 }, factor: 0.75 },
    )
    expect(next).toEqual({ base: 1, scale: 1.5, tx: -192.5, ty: -100 })
  })

  it('only treats a pan as a drag once it passes the click suppression threshold', () => {
    expect(didImagePanMove({ x: 10, y: 10 }, { x: 12, y: 12 })).toBe(false)
    expect(didImagePanMove({ x: 10, y: 10 }, { x: 13, y: 10 })).toBe(true)
  })

  it('suppresses the next click after a drag or pinch interaction', () => {
    expect(
      shouldSuppressImageClickAfterInteraction({ panMoved: false, pinchActive: false }),
    ).toBe(false)
    expect(
      shouldSuppressImageClickAfterInteraction({ panMoved: true, pinchActive: false }),
    ).toBe(true)
    expect(
      shouldSuppressImageClickAfterInteraction({ panMoved: false, pinchActive: true }),
    ).toBe(true)
  })
})
