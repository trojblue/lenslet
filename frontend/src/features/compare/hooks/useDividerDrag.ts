import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react'
import {
  type ImageContact, tryReleasePointerCapture, trySetPointerCapture,
} from '../../../shared/hooks/useImageGestures'

export const MIN_COMPARE_SPLIT_PCT = 5
export const MAX_COMPARE_SPLIT_PCT = 95

type StageRect = Pick<DOMRectReadOnly, 'left' | 'width'>

type DividerDragSessionOptions = {
  start: ImageContact
  offsetX: number
  target: HTMLElement
  listenerTarget: Pick<Window, 'addEventListener' | 'removeEventListener'>
  getStageRect: () => StageRect | null
  setSplitPct: (value: number) => void
}

type DividerDragSession = {
  cleanup: () => void
  isActive: () => boolean
  contact: () => ImageContact
}

type UseDividerDragOptions = {
  getStage: () => HTMLElement | null
  setSplitPct: Dispatch<SetStateAction<number>>
}

export function clampCompareSplitPct(value: number): number {
  return Math.min(MAX_COMPARE_SPLIT_PCT, Math.max(MIN_COMPARE_SPLIT_PCT, value))
}

export function splitPctFromClientX(clientX: number, rect: StageRect): number | null {
  if (!Number.isFinite(rect.width) || rect.width <= 0) return null
  return clampCompareSplitPct(((clientX - rect.left) / rect.width) * 100)
}

export function createDividerDragSession({
  start,
  offsetX,
  target,
  listenerTarget,
  getStageRect,
  setSplitPct,
}: DividerDragSessionOptions): DividerDragSession {
  let active = true
  let contact = start
  const { pointerId } = start

  const updateFromClientX = (clientX: number) => {
    const rect = getStageRect()
    if (!rect) return
    const nextPct = splitPctFromClientX(clientX - offsetX, rect)
    if (nextPct === null) return
    setSplitPct(nextPct)
  }

  const cleanup = () => {
    if (!active) return
    active = false
    tryReleasePointerCapture(target, pointerId)
    listenerTarget.removeEventListener('pointermove', onMove as EventListener)
    listenerTarget.removeEventListener('pointerup', onEnd as EventListener)
    listenerTarget.removeEventListener('pointercancel', onEnd as EventListener)
    target.removeEventListener('lostpointercapture', onEnd as EventListener)
  }

  const onMove = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return
    event.preventDefault()
    contact = { pointerId, clientX: event.clientX, clientY: event.clientY }
    updateFromClientX(event.clientX)
  }

  const onEnd = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return
    cleanup()
  }

  trySetPointerCapture(target, pointerId)
  listenerTarget.addEventListener('pointermove', onMove as EventListener)
  listenerTarget.addEventListener('pointerup', onEnd as EventListener)
  listenerTarget.addEventListener('pointercancel', onEnd as EventListener)
  target.addEventListener('lostpointercapture', onEnd as EventListener)

  return {
    cleanup,
    isActive: () => active,
    contact: () => contact,
  }
}

export function useDividerDrag({
  getStage,
  setSplitPct,
}: UseDividerDragOptions) {
  const sessionRef = useRef<DividerDragSession | null>(null)

  useEffect(() => {
    return () => {
      sessionRef.current?.cleanup()
      sessionRef.current = null
    }
  }, [])

  const start = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = getStage()
    if (!stage || event.button !== 0) return
    if (event.pointerType === 'touch' && !event.isPrimary) return
    event.preventDefault()
    event.stopPropagation()
    const target = event.currentTarget
    const bounds = target.getBoundingClientRect()
    target.querySelector('input')?.focus({ preventScroll: true })
    sessionRef.current?.cleanup()
    sessionRef.current = createDividerDragSession({
      start: { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY },
      offsetX: event.clientX - (bounds.left + bounds.width / 2),
      target,
      listenerTarget: window,
      getStageRect: () => getStage()?.getBoundingClientRect() ?? null,
      setSplitPct,
    })
  }, [getStage, setSplitPct])

  // A second contact turns an in-progress divider drag into a stage pinch.
  const takeContact = useCallback(() => {
    const session = sessionRef.current
    if (!session?.isActive()) return null
    session.cleanup()
    sessionRef.current = null
    return session.contact()
  }, [])

  return { start, takeContact }
}
