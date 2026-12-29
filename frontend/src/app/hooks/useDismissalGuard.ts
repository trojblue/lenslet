import { useRef, type MouseEvent, type PointerEvent } from 'react'
import { DOUBLE_CLICK_SUPPRESSION_MS, TAP_MOVE_TOLERANCE_PX } from '../../lib/touch'

type Press = { x: number; y: number; pointerType: string }

type Dismissal = Press & { until: number; resolvesEdit: boolean; toggle: string | null }

/** A closing control or a scrolling disclosure can expose a different action under the pointer. */
export function useDismissalGuard() {
  const press = useRef<Press | null>(null)
  const dismissal = useRef<Dismissal | null>(null)

  function startPress(event: MouseEvent, pointerType: string) {
    const { clientX: x, clientY: y } = event
    press.current = pointerType && event.button === 0 ? { x, y, pointerType } : null
    const first = dismissal.current
    if (!first) return
    // Compare actual contacts before touch hit testing adjusts click coordinates.
    const moved = Math.hypot(x - first.x, y - first.y) > TAP_MOVE_TOLERANCE_PX
    // Keep a disclosure immediately reversible if it stayed in place.
    const sameToggle = first.toggle && event.target instanceof Element
      && event.target.closest('[data-scroll-toggle]')?.getAttribute('data-scroll-toggle') === first.toggle
    if (!press.current || pointerType !== first.pointerType || moved || sameToggle) {
      dismissal.current = null
    }
  }

  function onPointerDownCapture(event: PointerEvent) {
    startPress(event, event.isPrimary ? event.pointerType : '')
    // The exposed image stage takes focus as soon as a gesture starts.
    if (dismissal.current && event.timeStamp < dismissal.current.until) event.stopPropagation()
  }

  function guard(event: MouseEvent) {
    // Touch-enabled Firefox can send mousedown without pointerdown. Keep
    // a real contact through its compatibility events, but only for one click.
    if (event.type === 'mousedown' && !press.current) startPress(event, 'mouse')
    const contact = press.current
    if (event.type === 'click') press.current = null
    const first = dismissal.current
    // Touch and a change of mouse target can both restart the click count.
    const repeat = first && (first.pointerType === 'touch' || first.resolvesEdit || first.toggle)
      && event.timeStamp < first.until
    if (first && event.detail && (event.detail > 1 || repeat)) {
      event.preventDefault()
      event.stopPropagation()
    } else if (event.type === 'click') {
      const dismiss = event.target instanceof Element
        && event.target.closest('[data-dismiss-overlay], [data-resolve-edit], [data-scroll-toggle]')
      dismissal.current = event.detail && dismiss && contact
        ? {
            ...contact,
            until: event.timeStamp + DOUBLE_CLICK_SUPPRESSION_MS,
            resolvesEdit: dismiss.hasAttribute('data-resolve-edit'),
            toggle: dismiss.getAttribute('data-scroll-toggle'),
          }
        : null
    }
  }

  // Suppress focus transfer on mousedown as well as the underlying action.
  return {
    onPointerDownCapture,
    onPointerCancelCapture: () => { press.current = null },
    onMouseDownCapture: guard,
    onClickCapture: guard,
    onDoubleClickCapture: guard,
  }
}
