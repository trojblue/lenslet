import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  type ImageTransform,
  type Point,
  type Size,
  captureNormalizedImageCenter,
  fitImageToContainer,
  restoreImageTransformForCenter,
} from '../../../lib/imageTransform'
import {
  type ImageGesture, readElementSize, transformForGesture, useImageGestures, useImageStageResize,
} from '../../../shared/hooks/useImageGestures'
import { comparePanBounds } from '../compareAutoFit'

const IDENTITY_TRANSFORM: ImageTransform = { base: 1, scale: 1, tx: 0, ty: 0 }
const CENTER = { x: 0.5, y: 0.5 }

type CompareTransform = {
  scale: number
  a: ImageTransform
  b: ImageTransform
}

const INITIAL: CompareTransform = { scale: 1, a: IDENTITY_TRANSFORM, b: IDENTITY_TRANSFORM }

type UseCompareZoomPanOptions = {
  pairKey: string | null
  imageA: Size | null
  imageB: Size | null
}

export function useCompareZoomPan({ pairKey, imageA, imageB }: UseCompareZoomPanOptions) {
  const fittedPair = useRef<string | null>(null)
  const centerA = useRef(CENTER)
  const centerB = useRef(CENTER)
  const move = useCallback((transform: CompareTransform, gesture: ImageGesture) => {
    if (!imageA || !imageB) return null
    const bounds = comparePanBounds(transform.scale * gesture.factor)
    const a = transformForGesture(transform.a, imageA, gesture, bounds)
    const b = transformForGesture(transform.b, imageB, gesture, bounds)
    centerA.current = captureNormalizedImageCenter({ container: gesture.container, image: imageA, transform: a })
    centerB.current = captureNormalizedImageCenter({ container: gesture.container, image: imageB, transform: b })
    return { a, b, scale: a.scale }
  }, [imageA, imageB])

  const {
    transform, transformRef, commit, cancelGesture, containerRef, dragging, zoomBy, handleImageKey,
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel,
    shouldSuppressSurfaceClick,
  } = useImageGestures(INITIAL, move)

  const synchronizeView = useCallback((reset: boolean) => {
    const container = readElementSize(containerRef.current)
    if (!container) return
    if (reset) {
      centerA.current = CENTER
      centerB.current = CENTER
      cancelGesture()
    }
    const scale = reset ? 1 : transformRef.current.scale
    const transformFor = (image: Size | null, center: Point) => {
      if (!image) return IDENTITY_TRANSFORM
      return reset ? fitImageToContainer(container, image) : restoreImageTransformForCenter({
        container, image, center, scale, clampOptions: comparePanBounds(scale),
      })
    }
    commit({
      a: transformFor(imageA, centerA.current),
      b: transformFor(imageB, centerB.current),
      scale,
    })
  }, [cancelGesture, commit, containerRef, transformRef, imageA, imageB])

  // Only a promoted pair resets the view. A thumbnail upgrade preserves both
  // normalized centers, zoom and divider position.
  useLayoutEffect(() => {
    if (!pairKey) return
    synchronizeView(fittedPair.current !== pairKey)
    fittedPair.current = pairKey
  }, [pairKey, synchronizeView])

  const resetView = useCallback(() => synchronizeView(true), [synchronizeView])
  const preserveCenterAfterResize = useCallback(() => {
    cancelGesture()
    synchronizeView(false)
  }, [cancelGesture, synchronizeView])

  useImageStageResize(containerRef, preserveCenterAfterResize)

  return {
    transform, dragging, containerRef, zoomBy, resetView, shouldSuppressSurfaceClick, handleImageKey,
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel,
  }
}
