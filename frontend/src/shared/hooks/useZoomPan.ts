import { useCallback, useRef, type PointerEvent } from 'react'
import {
  type ImageTransform,
  type Point,
  type Size,
  captureNormalizedImageCenter,
  fitImageToContainer,
  restoreImageTransformForCenter,
  zoomedToActualSize,
  zoomImageTransformAroundPoint,
} from '../../lib/imageTransform'
import {
  type ImageGesture, readElementSize, transformForGesture, useImageGestures, useImageStageResize,
} from './useImageGestures'

const PAN_SLACK = { panSlack: 'always' } as const
// A small image may fit at 100% without the user asking to stay at 1:1.
type View = ImageTransform & { actual?: boolean }
const IDENTITY_TRANSFORM: View = { base: 1, scale: 1, tx: 0, ty: 0 }

function readImageSize(image: HTMLImageElement | null): Size | null {
  if (!image?.naturalWidth || !image.naturalHeight) return null
  return { width: image.naturalWidth, height: image.naturalHeight }
}

export function useZoomPan() {
  const imgRef = useRef<HTMLImageElement | null>(null)
  const center = useRef<Point>({ x: 0.5, y: 0.5 })
  const move = useCallback((transform: View, gesture: ImageGesture): View | null => {
    const image = readImageSize(imgRef.current)
    if (!image) return null
    const next = transformForGesture(transform, image, gesture, PAN_SLACK)
    center.current = captureNormalizedImageCenter({ container: gesture.container, image, transform: next })
    const actual = next.scale === transform.scale ? transform.actual : zoomedToActualSize(next)
    return actual ? { ...next, actual } : next
  }, [])
  const {
    transform, transformRef, commit, cancelGesture, containerRef, dragging, zoomBy, handleImageKey: handleKey,
    handlePointerDown: beginGesture, handlePointerMove, handlePointerUp, handlePointerCancel,
    shouldSuppressSurfaceClick,
  } = useImageGestures(IDENTITY_TRANSFORM, move)

  const prepareImagePromotion = useCallback((imageElement: HTMLImageElement, preserveView = false): boolean => {
    const container = readElementSize(containerRef.current)
    const image = readImageSize(imageElement)
    if (!container || !image) return false
    cancelGesture()
    if (preserveView) {
      const { scale, actual } = transformRef.current
      const next = restoreImageTransformForCenter({
        container, image, center: center.current, scale: actual ? 'actual' : scale, clampOptions: PAN_SLACK,
      })
      commit({ ...next, actual })
    } else {
      center.current = { x: 0.5, y: 0.5 }
      commit(fitImageToContainer(container, image))
    }
    return true
  }, [cancelGesture, commit, containerRef, transformRef])

  const resetView = useCallback(() => {
    if (imgRef.current) prepareImagePromotion(imgRef.current)
  }, [prepareImagePromotion])

  const preserveCenterAfterResize = useCallback(() => {
    if (imgRef.current) prepareImagePromotion(imgRef.current, true)
  }, [prepareImagePromotion])

  useImageStageResize(containerRef, preserveCenterAfterResize)

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const image = imgRef.current
    if (!image || (event.target as Element).closest('button, a, input, select, textarea, [role="button"], .media-filename')) return
    // A pinch can start in the letterbox above or beside a fitted image.
    if (event.pointerType !== 'touch' && event.target !== image && transformRef.current.scale <= 1) return
    beginGesture(event)
  }, [beginGesture, transformRef])

  const zoomToPercent = useCallback((percent: number): boolean => {
    const container = readElementSize(containerRef.current)
    const image = readImageSize(imgRef.current)
    if (!container || !image) return false
    const nextScale = (percent / 100) / transformRef.current.base
    const next = zoomImageTransformAroundPoint({
      container, image, transform: transformRef.current,
      point: { x: container.width / 2, y: container.height / 2 },
      nextScale, clampOptions: PAN_SLACK,
    })
    center.current = captureNormalizedImageCenter({ container, image, transform: next })
    commit({ ...next, actual: percent === 100 })
    return true
  }, [commit, containerRef, transformRef])

  const toggleActualSize = useCallback(() => {
    if (transformRef.current.actual) resetView()
    else zoomToPercent(100)
  }, [transformRef, resetView, zoomToPercent])

  const handleImageKey = useCallback((event: KeyboardEvent) => handleKey(event, toggleActualSize),
    [handleKey, toggleActualSize])

  return {
    ...transform, dragging, containerRef, imgRef,
    resetView, prepareImagePromotion, zoomBy, zoomToPercent, toggleActualSize, handleImageKey,
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel, shouldSuppressSurfaceClick,
  }
}
