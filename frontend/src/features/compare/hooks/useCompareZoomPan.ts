import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  type ImageTransform,
  type Size,
  captureNormalizedImageCenter,
  fitImageToContainer,
  maxImageScale,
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
  actualSide?: 'a' | 'b'
}

const INITIAL: CompareTransform = { scale: 1, a: IDENTITY_TRANSFORM, b: IDENTITY_TRANSFORM }

// Both images must stop at the same multiple of fit, even when only one
// original needs more than 8× to reach its native resolution.
function pairLimit({ a, b }: Pick<CompareTransform, 'a' | 'b'>) {
  return maxImageScale(Math.min(a.base, b.base))
}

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
    const bounds = { ...comparePanBounds(transform.scale * gesture.factor), maxScale: pairLimit(transform) }
    const a = transformForGesture(transform.a, imageA, gesture, bounds)
    const b = transformForGesture(transform.b, imageB, gesture, bounds)
    centerA.current = captureNormalizedImageCenter({ container: gesture.container, image: imageA, transform: a })
    centerB.current = captureNormalizedImageCenter({ container: gesture.container, image: imageB, transform: b })
    return { a, b, scale: a.scale, actualSide: a.scale === transform.scale ? transform.actualSide : undefined }
  }, [imageA, imageB])

  const {
    transform, transformRef, commit, cancelGesture, containerRef, dragging, heldAt, zoomBy, handleImageKey,
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel,
    shouldSuppressSurfaceClick,
  } = useImageGestures(INITIAL, move, { allowHold: true })

  const synchronizeView = useCallback((reset: boolean, actualSize?: 'a' | 'b') => {
    const container = readElementSize(containerRef.current)
    if (!container) return
    if (reset) {
      centerA.current = CENTER
      centerB.current = CENTER
      cancelGesture()
    }
    if (!imageA || !imageB) return commit(INITIAL)
    const fit = { a: fitImageToContainer(container, imageA), b: fitImageToContainer(container, imageB) }
    if (reset) return commit({ ...fit, scale: 1 })
    const actualSide = actualSize ?? transformRef.current.actualSide
    const scale = actualSide ? 1 / fit[actualSide].base : transformRef.current.scale
    const clampOptions = { ...comparePanBounds(scale), maxScale: pairLimit(fit) }
    const a = restoreImageTransformForCenter({ container, image: imageA, center: centerA.current, scale, clampOptions })
    const b = restoreImageTransformForCenter({ container, image: imageB, center: centerB.current, scale, clampOptions })
    commit({ a, b, scale: a.scale, actualSide })
  }, [cancelGesture, commit, containerRef, transformRef, imageA, imageB])

  // Only a promoted pair resets the view. A thumbnail upgrade preserves both
  // normalized centers, zoom and divider position.
  useLayoutEffect(() => {
    if (!pairKey) return
    synchronizeView(fittedPair.current !== pairKey)
    fittedPair.current = pairKey
  }, [pairKey, synchronizeView])

  const resetView = useCallback(() => synchronizeView(true), [synchronizeView])
  const toggleActualSize = useCallback((side: 'a' | 'b') => {
    cancelGesture()
    synchronizeView(Boolean(transformRef.current.actualSide), side)
  }, [cancelGesture, synchronizeView, transformRef])
  const preserveCenterAfterResize = useCallback(() => {
    cancelGesture()
    synchronizeView(false)
  }, [cancelGesture, synchronizeView])

  useImageStageResize(containerRef, preserveCenterAfterResize)

  return {
    transform, maxScale: pairLimit(transform), dragging, heldAt, containerRef, zoomBy, toggleActualSize, resetView,
    shouldSuppressSurfaceClick, handleImageKey,
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel,
  }
}
