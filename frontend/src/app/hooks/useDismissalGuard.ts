import { useRef, type MouseEvent, type PointerEvent } from 'react'
import { DOUBLE_CLICK_SUPPRESSION_MS, TAP_MOVE_TOLERANCE_PX } from '../../lib/touch'

type Press = { x: number; y: number; pointerType: string }

/** A closing control can disappear between the clicks of a double-click. */
export function useDismissalGuard() {
  const press = useRef<Press | null>(null)
  const dismissal = useRef<(Press & { until: number }) | null>(null)

  function onPointerDownCapture(event: PointerEvent) {
    const { clientX: x, clientY: y, pointerType } = event
    press.current = event.isPrimary && event.button === 0 ? { x, y, pointerType } : null
    const first = dismissal.current
    if (!first) return
    // Compare actual contacts before touch hit testing adjusts click coordinates.
    const moved = Math.hypot(x - first.x, y - first.y) > TAP_MOVE_TOLERANCE_PX
    if (!press.current || pointerType !== first.pointerType || moved) {
      dismissal.current = null
    } else if (event.timeStamp < first.until) {
      // The exposed image stage takes focus as soon as a gesture starts.
      event.stopPropagation()
    }
  }

  function guard(event: MouseEvent) {
    const first = dismissal.current
    // WebKit emits two single clicks for double taps. Keyboard activations
    // have zero detail and always pass through.
    const repeatedTap = first?.pointerType === 'touch' && event.timeStamp < first.until
    if (first && event.detail && (event.detail > 1 || repeatedTap)) {
      event.preventDefault()
      event.stopPropagation()
    } else if (event.type === 'click') {
      const dismiss = event.target instanceof Element && event.target.closest('[data-dismiss-overlay]')
      dismissal.current = event.detail && dismiss && press.current
        ? { ...press.current, until: event.timeStamp + DOUBLE_CLICK_SUPPRESSION_MS }
        : null
    }
  }

  // Suppress focus transfer on mousedown as well as the underlying action.
  return { onPointerDownCapture, onMouseDownCapture: guard, onClickCapture: guard, onDoubleClickCapture: guard }
}
