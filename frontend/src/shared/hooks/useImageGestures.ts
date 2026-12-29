import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { createBrowserFrameScheduler } from '../../lib/frameScheduler'
import { hasShortcutModifier, isImageSlider, isInputElement } from '../../lib/keyboard'
import { DOUBLE_CLICK_SUPPRESSION_MS, LONG_PRESS_DELAY_MS } from '../../lib/touch'
import {
  clampImageScale, clampImageTransform, panImageTransform, zoomImageTransformAroundPoint,
  type ImageTransform, type ImageTransformClampOptions, type Point, type Size,
} from '../../lib/imageTransform'

function getDistance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function getCenter(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

export function trySetPointerCapture(target: HTMLElement, pointerId: number): void {
  try {
    target.setPointerCapture(pointerId)
  } catch {
    // Ignore browsers that reject pointer capture here.
  }
}

export function tryReleasePointerCapture(target: HTMLElement, pointerId: number): void {
  try {
    target.releasePointerCapture(pointerId)
  } catch {
    // Ignore browsers that reject pointer capture release.
  }
}

function focusImageStage(element: HTMLElement): void {
  element.closest<HTMLElement>('dialog, [role="dialog"]')?.focus({ preventScroll: true })
}

// A filename, diagnostic or Retry control can disappear on navigation.
// Firefox and WebKit skip focusout when removing a focused element. Return
// focus before removal so the next Enter doesn't activate the Back button.
export function useMediaControlRef<T extends HTMLElement>(ref?: { current: T | null }) {
  const local = useRef<T | null>(null)
  const control = ref ?? local
  return useCallback((node: T | null) => {
    const previous = control.current
    if (!node && previous?.contains(document.activeElement)) focusImageStage(previous)
    control.current = node
  }, [control])
}

export function readElementSize(element: HTMLElement | null): DOMRect | null {
  if (!element) return null
  const rect = element.getBoundingClientRect()
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null
  }
  return rect
}

// A docked panel can change the stage during a React commit. Browser zoom
// and orientation changes can also resize it independently of React.
export function useImageStageResize(
  container: RefObject<HTMLElement | null>,
  onResize: () => void,
): void {
  const previous = useRef<DOMRect | null>(null)
  const measure = useCallback(() => {
    const next = readElementSize(container.current)
    const last = previous.current
    if (!next || (last && last.width === next.width && last.height === next.height)) return
    previous.current = next
    if (last) onResize()
  }, [container, onResize])

  useLayoutEffect(measure)
  useLayoutEffect(() => {
    const stage = container.current
    if (!stage) return
    const resize = () => flushSync(measure)
    const observer = new ResizeObserver(resize)
    observer.observe(stage)
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('resize', resize)
      observer.disconnect()
    }
  }, [container, measure])
}

// All pan, pinch and wheel anchors are measured from the same image stage.
export function stagePoint(event: Pick<MouseEvent, 'clientX' | 'clientY'>, bounds: Pick<DOMRect, 'left' | 'top'>): Point {
  return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
}

// A smooth scroll can send many tiny deltas per notch. Scale by distance in
// the browser's reported units and cap a single event at one keyboard step.
export function wheelZoomSteps({ deltaMode, deltaY }: Pick<WheelEvent, 'deltaMode' | 'deltaY'>): number {
  const unitsPerStep = deltaMode === 0 ? 120 : deltaMode === 1 ? 3 : 1
  return Math.max(-1, Math.min(1, -deltaY / unitsPerStep))
}

function useImageStageInput(
  container: RefObject<HTMLElement | null>,
  zoom: (direction: number, event: WheelEvent) => void,
): void {
  useLayoutEffect(() => {
    const stage = container.current
    if (!stage) return
    function overControl({ target }: Event) {
      return target instanceof Element && target.closest('button, [role="alert"], .media-filename')
    }
    function onWheel(event: WheelEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) return
      const steps = wheelZoomSteps(event)
      if (!steps || overControl(event)) return
      event.preventDefault()
      zoom(steps, event)
    }
    function onTouchMove(event: TouchEvent) {
      // With touch-action:none Chromium can still treat the next toolbar
      // tap as a fling cancellation after a quick pan or divider drag.
      if (event.cancelable && !overControl(event)) event.preventDefault()
    }
    // React delegates both events to passive listeners.
    const events = new AbortController()
    const options = { passive: false, signal: events.signal }
    stage.addEventListener('wheel', onWheel, options)
    stage.addEventListener('touchmove', onTouchMove, options)
    return () => events.abort()
  }, [container, zoom])
}

const CLICK_SUPPRESSION_DRAG_DISTANCE_PX = 3
const ZOOM_BASE = 1.2

type ImageKeyEvent = Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'isComposing'>

export function imageKeyAction(event: ImageKeyEvent): { zoom: number | 'actual' } | Point | null {
  if (event.isComposing || hasShortcutModifier(event)) return null
  // Match the typed character across keyboard layouts and the numeric pad.
  if (event.key === '+' || event.key === '=') return { zoom: 1 }
  if (event.key === '-' || event.key === '−') return { zoom: -1 }
  if (!event.shiftKey && event.key.toLowerCase() === 'z') return { zoom: 'actual' }
  if (!event.shiftKey) return null
  switch (event.key) {
    case 'ArrowLeft': return { x: 1, y: 0 }
    case 'ArrowRight': return { x: -1, y: 0 }
    case 'ArrowUp': return { x: 0, y: 1 }
    case 'ArrowDown': return { x: 0, y: -1 }
    default: return null
  }
}

export function didImagePanMove(start: Point, next: Point): boolean {
  return getDistance(start, next) >= CLICK_SUPPRESSION_DRAG_DISTANCE_PX
}

export function shouldSuppressImageClickAfterInteraction(params: {
  panMoved: boolean
  pinchActive: boolean
}): boolean {
  return params.panMoved || params.pinchActive
}

export type ImageGesture = {
  container: Size
  origin: Point
  point: Point
  factor: number
}

export function transformForGesture(
  transform: ImageTransform,
  image: Size,
  { container, origin, point, factor }: ImageGesture,
  clampOptions?: ImageTransformClampOptions,
): ImageTransform {
  const dx = point.x - origin.x
  const dy = point.y - origin.y
  if (factor === 1) {
    return panImageTransform({ container, image, transform, dx, dy, clampOptions })
  }
  const nextScale = clampImageScale(transform.scale * factor, transform.base, clampOptions)
  // A moving pinch translates and scales in a single step. Clamping the
  // two operations separately loses the anchor near an image edge.
  if (dx || dy) {
    const ratio = nextScale / transform.scale
    return clampImageTransform(container, image, {
      ...transform,
      scale: nextScale,
      tx: point.x - (origin.x - transform.tx) * ratio,
      ty: point.y - (origin.y - transform.ty) * ratio,
    }, clampOptions)
  }
  return zoomImageTransformAroundPoint({ container, image, transform, point, nextScale, clampOptions })
}

export type ImageContact = Pick<globalThis.PointerEvent, 'pointerId' | 'clientX' | 'clientY'>
type StageEvent = PointerEvent<HTMLDivElement>

type GestureStart<T> = {
  origin: Point
  distance: number
  transform: T
  moved: boolean
}

// A viewer and a comparison pair differ only in how many images receive
// the gesture. They share pointer ownership, anchors and frame scheduling.
export function useImageGestures<T>(
  initial: T,
  move: (transform: T, gesture: ImageGesture) => T | null,
  { allowHold = false } = {},
) {
  const [transform, setTransform] = useState(initial)
  const [dragging, setDragging] = useState(false)
  const [heldAt, setHeldAt] = useState<number | null>(null)
  const [scheduler] = useState(createBrowserFrameScheduler)
  const transformRef = useRef(initial)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const pointers = useRef(new Map<number, Point>())
  const start = useRef<GestureStart<T> | null>(null)
  const suppressUntil = useRef(0)
  useLayoutEffect(() => () => scheduler.cancel(), [scheduler])

  const anchorGesture = useCallback((moved = false) => {
    setHeldAt(null)
    const [a, b] = pointers.current.values()
    start.current = a ? {
      origin: b ? getCenter(a, b) : a,
      distance: b ? getDistance(a, b) : 0,
      transform: transformRef.current,
      moved,
    } : null
    setDragging(Boolean(a))
  }, [])

  const commit = useCallback((next: T) => {
    scheduler.cancel()
    transformRef.current = next
    // An original can decode under a stationary finger. Keep the same
    // contact (including its hold timer) until it moves or is released.
    const contact = start.current
    if (contact) {
      if (contact.moved || pointers.current.size > 1) anchorGesture(contact.moved)
      else contact.transform = next
    }
    setTransform(next)
  }, [anchorGesture, scheduler])

  const enqueue = useCallback((gesture: ImageGesture, drag?: GestureStart<T>) => {
    const next = move(drag ? drag.transform : transformRef.current, gesture)
    if (!next) return
    transformRef.current = next
    // A wheel or keyboard adjustment during a drag is the new starting point.
    if (!drag && start.current) anchorGesture(true)
    // Commit the coalesced input before this frame paints. A normal state
    // update inside rAF leaves the image one frame behind the pointer.
    scheduler.schedule(() => flushSync(() => setTransform(transformRef.current)))
  }, [anchorGesture, move, scheduler])

  const zoomBy = useCallback((direction: number, event?: WheelEvent) => {
    const container = readElementSize(containerRef.current)
    if (!container) return
    const point = event ? stagePoint(event, container) : { x: container.width / 2, y: container.height / 2 }
    enqueue({ container, origin: point, point, factor: Math.pow(ZOOM_BASE, direction) })
  }, [enqueue])

  useImageStageInput(containerRef, zoomBy)

  const handleImageKey = useCallback((event: KeyboardEvent, toggleActualSize: () => void): boolean => {
    if (event.defaultPrevented) return false
    const action = imageKeyAction(event)
    if (!action) return false
    // Plain arrows still belong to the range. Shift + arrows pan the image.
    if (isInputElement(event.target) && !isImageSlider(event.target)) return false
    if ('zoom' in action) {
      if (action.zoom === 'actual') {
        if (!event.repeat) toggleActualSize()
      } else zoomBy(action.zoom)
    } else {
      const container = readElementSize(containerRef.current)
      if (!container) return false
      // Move the viewport toward the requested edge, one tenth at a time.
      const point = { x: action.x * container.width / 10, y: action.y * container.height / 10 }
      enqueue({ container, origin: { x: 0, y: 0 }, point, factor: 1 })
    }
    event.preventDefault()
    return true
  }, [enqueue, zoomBy])

  const cancelGesture = useCallback(() => {
    const stage = containerRef.current
    if (stage) {
      for (const id of pointers.current.keys()) tryReleasePointerCapture(stage, id)
    }
    pointers.current.clear()
    start.current = null
    setHeldAt(null)
    setDragging(false)
  }, [])

  useEffect(() => {
    if (!dragging) return
    // Only an uninterrupted, stationary first contact can reveal one side.
    // A pan marks it as moved. A pinch or release replaces the gesture.
    const contact = start.current
    const timer = allowHold && contact && pointers.current.size === 1 ? window.setTimeout(() => {
      const width = containerRef.current?.clientWidth
      if (width && start.current === contact && !contact.moved) setHeldAt(contact.origin.x / width)
    }, LONG_PRESS_DELAY_MS) : undefined
    window.addEventListener('blur', cancelGesture)
    if (allowHold) document.addEventListener('focusin', cancelGesture)
    document.addEventListener('visibilitychange', cancelGesture)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', cancelGesture)
      if (allowHold) document.removeEventListener('focusin', cancelGesture)
      document.removeEventListener('visibilitychange', cancelGesture)
    }
  }, [allowHold, cancelGesture, dragging])

  const handlePointerDown = useCallback((event: StageEvent, first?: ImageContact | null) => {
    if (event.button !== 0 || pointers.current.size >= 2) return
    const stage = event.currentTarget
    const bounds = readElementSize(stage)
    if (!bounds || event.clientX < bounds.left || event.clientX > bounds.right
      || event.clientY < bounds.top || event.clientY > bounds.bottom) return
    event.preventDefault()
    event.stopPropagation()
    // A slider owns the arrow keys while focused. A click or tap back on
    // the image returns them to photo navigation, including after a pinch.
    if (event.isPrimary || first) {
      focusImageStage(stage)
    }
    const capture = (contact: ImageContact) => {
      pointers.current.set(contact.pointerId, stagePoint(contact, bounds))
      trySetPointerCapture(stage, contact.pointerId)
    }
    if (first) capture(first)
    capture(event)
    anchorGesture()
  }, [anchorGesture])

  const handlePointerMove = useCallback((event: StageEvent) => {
    const active = start.current
    if (!active || !pointers.current.has(event.pointerId)) return
    const container = readElementSize(event.currentTarget)
    if (!container) return
    pointers.current.set(event.pointerId, stagePoint(event, container))
    const [a, b] = pointers.current.values()
    if (b && active.distance <= 2) {
      anchorGesture()
      return
    }
    const point = b ? getCenter(a, b) : a
    if (!b && !active.moved && !didImagePanMove(active.origin, point)) return
    active.moved = true
    const factor = b ? getDistance(a, b) / active.distance : 1
    enqueue({ container, origin: active.origin, point, factor }, active)
    // Drop excess travel at a pan limit so reversing moves immediately.
    // A pinch needs its original two-finger anchor and distance throughout.
    if (!b) {
      active.origin = point
      active.transform = transformRef.current
    }
  }, [anchorGesture, enqueue])

  const endPointer = useCallback((event: StageEvent) => {
    if (event.type === 'lostpointercapture' && event.target !== event.currentTarget) return
    if (!pointers.current.has(event.pointerId)) return
    if (heldAt != null || shouldSuppressImageClickAfterInteraction({
      panMoved: Boolean(start.current?.moved),
      pinchActive: pointers.current.size > 1,
    })) suppressUntil.current = performance.now() + DOUBLE_CLICK_SUPPRESSION_MS
    pointers.current.delete(event.pointerId)
    tryReleasePointerCapture(event.currentTarget, event.pointerId)
    anchorGesture()
  }, [anchorGesture, heldAt])

  const shouldSuppressSurfaceClick = useCallback(() => performance.now() < suppressUntil.current, [])

  return {
    transform, transformRef, commit, cancelGesture, containerRef, dragging, heldAt, zoomBy, handleImageKey,
    handlePointerDown, handlePointerMove, handlePointerUp: endPointer, handlePointerCancel: endPointer,
    shouldSuppressSurfaceClick,
  }
}
